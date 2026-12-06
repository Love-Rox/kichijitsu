/**
 * 予定の同期と書き戻し、およびリアルタイム通知の `/api/sync`・`/api/event/*`・`/api/events` (SSE)。
 * routes/api.ts から分割 (2026-07-25) — 挙動は変えていない。
 *
 * 書き戻し系 (patch/rsvp/create/delete) の共通方針: 結果はレスポンスで返さず ok のみ。正本は次の
 * 同期 (webhook/ポーリング → SSE 'changed' → クライアントの /api/sync) で還流する設計であり、
 * 失敗理由は一律 409 (rsvp の not_an_attendee のみ 422) にマップして、理由ごとの分岐を
 * クライアントに要求しない。
 */
import { Hono } from "hono";
// 検証を通していないボディは `unknown` のまま読む (readJsonBody<unknown>) ので、
// リクエスト型はここには要らない ―― 型は core/*.ts の isValid*Request (型ガード) が付ける。
import type {
  ApiError,
  EventCreateResponse,
  EventDeleteResponse,
  EventGuestsResponse,
  EventGuestsFollowingResponse,
  EventPatchResponse,
  EventColorResponse,
  EventMeetResponse,
  EventRsvpRequest,
  EventRsvpResponse,
  SyncRequest,
} from "@kichijitsu/shared";
import type { AppEnv } from "../types";
import { requireAuth } from "../middleware";
import { denyUnlessAccountInProfile, INVALID_JSON, readJsonBody } from "./guards";
import { isValidEventCreateRequest } from "../core/create-event";
import { isValidEventPatchRequest } from "../core/patch-event";
import { isValidEventDeleteRequest } from "../core/delete-event";
import { isValidEventGuestsRequest } from "../core/guest-edit";
import { isValidEventColorRequest } from "../core/event-color";
import { isValidEventMeetRequest } from "../core/event-meet";
import { respondFromRpcResult } from "./respond";
import { repairWatchIfNeeded } from "../watch-registration";
import { PROFILE_ID_HEADER } from "../durable-object/profile-hub-protocol";

export const eventRoutes = new Hono<AppEnv>();

eventRoutes.post("/api/sync", requireAuth, async (c) => {
  const profileId = c.get("profileId")!;
  const body = await readJsonBody<SyncRequest>(c);
  if (body === INVALID_JSON) return c.json<ApiError>({ error: "invalid_json" }, 400);
  if (!body?.accountId || !body?.calendarId) {
    return c.json<ApiError>({ error: "missing_accountId_or_calendarId" }, 400);
  }

  const denied = await denyUnlessAccountInProfile(c, body.accountId);
  if (denied) return denied;

  const stub = c.env.USER_SYNC.getByName(body.accountId);
  const result = await stub.sync(body.accountId, body.calendarId, body.deviceId, body.forceFull);
  if (result.ok) {
    // watch 自己修復 (best-effort)。正経路は選択トグル時の POST /api/watch のみなので、
    // watches 行の消失/取り違え (プロファイル作り直し事故など) を放置すると手動でトグルし
    // 直すまで直らない — ここで同期成功のたびに検知して直す。レスポンスはブロックしない。
    c.executionCtx.waitUntil(
      repairWatchIfNeeded(c.env, body.accountId, body.calendarId, profileId, Date.now()),
    );
  }
  return respondFromRpcResult(c, result);
});

// 予定の変更を Google へ書き戻す (フェーズ5、2026-07-22 全項目編集に拡張)。書き込み結果は
// レスポンスで返さない (ok のみ) — 正本は次の同期 (webhook/ポーリング → SSE 'changed' →
// クライアントの /api/sync) で還流する設計であり、ここで Google の応答をクライアントへ
// 整形して返すことはしない。失敗理由 (404/403/412/401 リトライ失敗など) は問わず一律 409 に
// マップする: クライアントはこれを「反映できなかった」信号としてローカルの
// 楽観更新をロールバックすればよく、理由ごとの分岐を必要としない。
// summary/location/description/isAllDay は optional — 未指定の旧クライアント (時刻のみ
// 送るリクエスト) もそのまま動く (後方互換)。
//
// ボディ検証は core/patch-event.ts の isValidEventPatchRequest (純関数・テストあり) に
// 出してある (2026-07-30、/api/event/create と同じ流儀) — startMs/endMs が optional に
// なり「両方指定 or 両方省略」の組み合わせ判定が要るようになったため。片方だけ届いた
// リクエストは 400 に落とす (そのまま流すと開始だけ動いて終了が据え置かれる、を参照)。
//
// 繰り返し予定の適用範囲 (この予定のみ / すべての予定) は eventId と時刻に解決済みの
// 形で届く — 「すべて」なら eventId が親 (シリーズ) の event id になり、内容だけの変更
// なら startMs/endMs が省略される。サーバーは範囲そのものを知らない (web/src/sync/
// recurrenceScope.ts 参照)。
eventRoutes.post("/api/event/patch", requireAuth, async (c) => {
  const body = await readJsonBody<unknown>(c);
  if (body === INVALID_JSON) return c.json<ApiError>({ error: "invalid_json" }, 400);
  if (!isValidEventPatchRequest(body)) {
    return c.json<ApiError>({ error: "missing_fields" }, 400);
  }

  const denied = await denyUnlessAccountInProfile(c, body.accountId);
  if (denied) return denied;

  const stub = c.env.USER_SYNC.getByName(body.accountId);
  const result = await stub.patchEvent(
    body.accountId,
    body.calendarId,
    body.eventId,
    body.startMs,
    body.endMs,
    body.timeZone,
    {
      summary: body.summary,
      location: body.location,
      description: body.description,
      transparency: body.transparency,
      isAllDay: body.isAllDay,
      // 未指定なら DO 側の resolveSendUpdates が既定 (externalOnly) を補う (2026-07-31)
      sendUpdates: body.sendUpdates,
    },
  );
  if (!result.ok) {
    console.warn(
      `event patch failed: account=${body.accountId} calendar=${body.calendarId} event=${body.eventId} status=${result.status} error=${result.error}`,
    );
    return c.json<ApiError>({ error: "patch_failed" }, 409);
  }

  return c.json<EventPatchResponse>({ ok: true });
});

// 自分の参加ステータス (RSVP) を Google へ書き戻す (2026-07-22)。認可チェック
// (requireAuth + denyUnlessAccountInProfile) は /api/event/patch と同じ。responseStatus は
// Google の4値のみ許可する。self attendee が見つからない予定は RpcResult.error ===
// "not_an_attendee" (core/rsvp-event.ts → NotAnAttendeeError → rpc-result.ts) として
// 422 で明確に区別して返す — それ以外の失敗は /api/event/patch と同じ一律 409
// (理由ごとの分岐をクライアントに要求しない方針)。
eventRoutes.post("/api/event/rsvp", requireAuth, async (c) => {
  const body = await readJsonBody<EventRsvpRequest>(c);
  if (body === INVALID_JSON) return c.json<ApiError>({ error: "invalid_json" }, 400);
  if (
    !body?.accountId ||
    !body?.calendarId ||
    !body?.eventId ||
    (body.responseStatus !== "accepted" &&
      body.responseStatus !== "declined" &&
      body.responseStatus !== "tentative" &&
      body.responseStatus !== "needsAction")
  ) {
    return c.json<ApiError>({ error: "missing_fields" }, 400);
  }

  const denied = await denyUnlessAccountInProfile(c, body.accountId);
  if (denied) return denied;

  const stub = c.env.USER_SYNC.getByName(body.accountId);
  const result = await stub.rsvpEvent(
    body.accountId,
    body.calendarId,
    body.eventId,
    body.responseStatus,
  );
  if (!result.ok) {
    console.warn(
      `event rsvp failed: account=${body.accountId} calendar=${body.calendarId} event=${body.eventId} status=${result.status} error=${result.error}`,
    );
    if (result.error === "not_an_attendee") {
      return c.json<ApiError>({ error: "not_an_attendee" }, 422);
    }
    return c.json<ApiError>({ error: "rsvp_failed" }, 409);
  }

  return c.json<EventRsvpResponse>({ ok: true });
});

// 予定の色 (Google の colorId) を変える。認可は /api/event/patch と同じ。失敗は一律 409。
eventRoutes.post("/api/event/color", requireAuth, async (c) => {
  const body = await readJsonBody<unknown>(c);
  if (body === INVALID_JSON) return c.json<ApiError>({ error: "invalid_json" }, 400);
  if (!isValidEventColorRequest(body)) return c.json<ApiError>({ error: "missing_fields" }, 400);

  const denied = await denyUnlessAccountInProfile(c, body.accountId);
  if (denied) return denied;

  const stub = c.env.USER_SYNC.getByName(body.accountId);
  const result = await stub.setEventColor(body.accountId, body.calendarId, body.eventId, body.colorId);
  if (!result.ok) {
    console.warn(
      `event color failed: account=${body.accountId} calendar=${body.calendarId} event=${body.eventId} status=${result.status} error=${result.error}`,
    );
    return c.json<ApiError>({ error: "color_failed" }, 409);
  }
  return c.json<EventColorResponse>({ ok: true });
});

// 既存の予定に Google Meet の会議を追加する。認可は /api/event/patch と同じ。失敗は一律 409。
eventRoutes.post("/api/event/meet", requireAuth, async (c) => {
  const body = await readJsonBody<unknown>(c);
  if (body === INVALID_JSON) return c.json<ApiError>({ error: "invalid_json" }, 400);
  if (!isValidEventMeetRequest(body)) return c.json<ApiError>({ error: "missing_fields" }, 400);

  const denied = await denyUnlessAccountInProfile(c, body.accountId);
  if (denied) return denied;

  const stub = c.env.USER_SYNC.getByName(body.accountId);
  const result = await stub.addEventMeet(body.accountId, body.calendarId, body.eventId);
  if (!result.ok) {
    console.warn(
      `event meet failed: account=${body.accountId} calendar=${body.calendarId} event=${body.eventId} status=${result.status} error=${result.error}`,
    );
    return c.json<ApiError>({ error: "meet_failed" }, 409);
  }
  return c.json<EventMeetResponse>({ ok: true, conferenceUrl: result.data.conferenceUrl });
});

// 予定のゲスト (参加者) を追加・削除する (2026-07-31)。認可チェック (requireAuth +
// denyUnlessAccountInProfile、routes/guards.ts) は /api/event/patch と同じ。
//
// **配列ではなく差分 (addEmails/removeEmails) を受け取る**: events.patch の attendees は
// 全置換で、クライアントが持つ一覧は MAX_DTO_ATTENDEES (50) 件で打ち切られていることが
// あるため、クライアントに配列を組ませると手元に無い参加者を巻き添えで消してしまう。
// read-modify-write は core/guest-event.ts が events.get の結果に対して行う。
//
// 主催者でない予定は RpcResult.error === "not_organizer" (core/guest-event.ts →
// NotOrganizerError → rpc-result.ts) として 422 で明確に区別して返す ―― RSVP の
// not_an_attendee と同じ流儀で、UI が「この予定のゲストは変更できません」という専用の
// 説明を出せるようにするため。それ以外の失敗は一律 409 (理由ごとの分岐を要求しない方針)。
eventRoutes.post("/api/event/guests", requireAuth, async (c) => {
  const body = await readJsonBody<unknown>(c);
  if (body === INVALID_JSON) return c.json<ApiError>({ error: "invalid_json" }, 400);
  if (!isValidEventGuestsRequest(body)) {
    return c.json<ApiError>({ error: "missing_fields" }, 400);
  }

  const denied = await denyUnlessAccountInProfile(c, body.accountId);
  if (denied) return denied;

  const stub = c.env.USER_SYNC.getByName(body.accountId);
  const result = await stub.editEventGuests(
    body.accountId,
    body.calendarId,
    body.eventId,
    body.addEmails,
    body.removeEmails,
  );
  if (!result.ok) {
    console.warn(
      `event guests failed: account=${body.accountId} calendar=${body.calendarId} event=${body.eventId} status=${result.status} error=${result.error}`,
    );
    if (result.error === "not_organizer") {
      return c.json<ApiError>({ error: "not_organizer" }, 422);
    }
    return c.json<ApiError>({ error: "guests_failed" }, 409);
  }

  return c.json<EventGuestsResponse>({ ok: true });
});

// 「これ以降」でゲストを変える (シリーズの分割、2026-11-07)。ボディは /api/event/guests と同じ
// (eventId は対象の回のインスタンス id)。安全に分割できない予定は、書き込みを何も行わずに
// 422 split_unsupported + reason で返す (UI が理由を日本語で出し分ける)。
eventRoutes.post("/api/event/guests-following", requireAuth, async (c) => {
  const body = await readJsonBody<unknown>(c);
  if (body === INVALID_JSON) return c.json<ApiError>({ error: "invalid_json" }, 400);
  if (!isValidEventGuestsRequest(body)) {
    return c.json<ApiError>({ error: "missing_fields" }, 400);
  }

  const denied = await denyUnlessAccountInProfile(c, body.accountId);
  if (denied) return denied;

  const stub = c.env.USER_SYNC.getByName(body.accountId);
  const result = await stub.editEventGuestsFollowing(
    body.accountId,
    body.calendarId,
    body.eventId,
    body.addEmails,
    body.removeEmails,
  );
  if (!result.ok) {
    console.warn(
      `event guests following failed: account=${body.accountId} calendar=${body.calendarId} event=${body.eventId} status=${result.status} error=${result.error}`,
    );
    if (result.error === "not_organizer") {
      return c.json<ApiError>({ error: "not_organizer" }, 422);
    }
    if (result.error.startsWith("split_unsupported:")) {
      return c.json(
        { error: "split_unsupported", reason: result.error.slice("split_unsupported:".length) },
        422,
      );
    }
    return c.json<ApiError>({ error: "guests_failed" }, 409);
  }

  return c.json<EventGuestsFollowingResponse>({
    ok: true,
    meetDropped: result.data.meetDropped,
  });
});

// 新規予定を Google へ作成する (フェーズ5、2026-07-29 全項目入力に拡張)。エラーの一律 409
// マッピング方針は /api/event/patch と同じ (コメント参照)。成功時は eventId のみ返す — UI が
// 楽観的 occurrence の id を確定 id に差し替えるためであり、それ以外の作成結果 (実際の start/end 等)
// を正本として返すことはしない。正本は次の同期 (webhook/ポーリング → SSE 'changed' →
// クライアントの /api/sync) で還流する。
//
// ボディ検証は core/create-event.ts の isValidEventCreateRequest (純関数・テストあり) に
// 出してある — /api/event/patch のようなインラインの条件式に location/description/isAllDay の
// 型と長さ、開始<終了 の整合まで足すと読めなくなるため (block-rules の
// isValidBlockRuleUpsertRequest と同じ流儀)。location/description/isAllDay は optional なので
// 未指定の旧クライアント (タイトルと時間帯だけ送るリクエスト) もそのまま通る (後方互換)。
eventRoutes.post("/api/event/create", requireAuth, async (c) => {
  const body = await readJsonBody<unknown>(c);
  if (body === INVALID_JSON) return c.json<ApiError>({ error: "invalid_json" }, 400);
  if (!isValidEventCreateRequest(body)) {
    return c.json<ApiError>({ error: "missing_fields" }, 400);
  }

  const denied = await denyUnlessAccountInProfile(c, body.accountId);
  if (denied) return denied;

  const stub = c.env.USER_SYNC.getByName(body.accountId);
  const result = await stub.createEvent(
    body.accountId,
    body.calendarId,
    body.title,
    body.startMs,
    body.endMs,
    body.timeZone,
    {
      location: body.location,
      description: body.description,
      transparency: body.transparency,
      isAllDay: body.isAllDay,
      eventType: body.eventType,
      outOfOffice:
        body.eventType === "outOfOffice"
          ? {
              autoDeclineMode:
                body.outOfOffice?.autoDeclineMode ?? "declineOnlyNewConflictingInvitations",
              declineMessage: body.outOfOffice?.declineMessage,
            }
          : undefined,
    },
  );
  if (!result.ok) {
    console.warn(
      `event create failed: account=${body.accountId} calendar=${body.calendarId} status=${result.status} error=${result.error}`,
    );
    return c.json<ApiError>({ error: "create_failed" }, 409);
  }

  return c.json<EventCreateResponse>({ ok: true, eventId: result.data });
});

// 予定を Google から削除する (フェーズ5)。404 (既に削除済み) は UserSyncDO.deleteEvent /
// deleteEventWithRetry の中で成功扱いにしている (冪等) ので、ここに届く時点で ok:false は
// 本当の失敗 (403/412/5xx や 401 リトライ失敗) のみ。エラーの一律 409 マッピング方針は
// /api/event/patch と同じ (コメント参照)。
//
// ボディ検証は core/delete-event.ts の isValidEventDeleteRequest (純関数・テストあり) に
// 出してある (2026-07-31、/api/event/patch と同じ流儀) — sendUpdates が増え、値の集合まで
// 見る必要が出たため。`none` は 400 に落とす (shared の EventSendUpdates のコメント参照)。
eventRoutes.post("/api/event/delete", requireAuth, async (c) => {
  const body = await readJsonBody<unknown>(c);
  if (body === INVALID_JSON) return c.json<ApiError>({ error: "invalid_json" }, 400);
  if (!isValidEventDeleteRequest(body)) {
    return c.json<ApiError>({ error: "missing_fields" }, 400);
  }

  const denied = await denyUnlessAccountInProfile(c, body.accountId);
  if (denied) return denied;

  const stub = c.env.USER_SYNC.getByName(body.accountId);
  // 未指定なら DO 側の resolveSendUpdates が既定 (externalOnly) を補う (2026-07-31)
  const result = await stub.deleteEvent(
    body.accountId,
    body.calendarId,
    body.eventId,
    body.sendUpdates,
  );
  if (!result.ok) {
    console.warn(
      `event delete failed: account=${body.accountId} calendar=${body.calendarId} event=${body.eventId} status=${result.status} error=${result.error}`,
    );
    return c.json<ApiError>({ error: "delete_failed" }, 409);
  }

  return c.json<EventDeleteResponse>({ ok: true });
});

// リアルタイム反映用の SSE ストリーム。通知はトリガーに過ぎず、データそのものは運ばない
// (クライアントは 'changed' を受けたら該当 accountId/calendarId を /api/sync で取りに行く)。
// ProfileHubDO 自身は自分の名前 (profileId) を知らないので、転送時にヘッダで明示的に渡す。
// settings.ts ではなくここに置くのは、POST /api/sync と同じ realtime→/api/sync の配管の
// 一部だから (SSE の 'changed' 通知がクライアントに /api/sync を叩かせる起点になる)。
eventRoutes.get("/api/events", requireAuth, async (c) => {
  const profileId = c.get("profileId")!;
  const stub = c.env.PROFILE_HUB.getByName(profileId);
  const headers = new Headers(c.req.raw.headers);
  headers.set(PROFILE_ID_HEADER, profileId);
  const forwarded = new Request(c.req.raw, { headers });
  return stub.fetch(forwarded);
});
