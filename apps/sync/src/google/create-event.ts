import type { EventSendUpdates, EventTransparency, OutOfOfficeAutoDecline } from "@kichijitsu/shared";
import { toDateOnly, toRfc3339Utc } from "./patch-event";

const CALENDAR_BASE = "https://www.googleapis.com/calendar/v3/calendars";

export interface CreateEventParams {
  calendarId: string;
  title: string;
  startMs: number;
  endMs: number;
  /** クライアントの IANA タイムゾーン。dateTime と併記して Google に渡す (isAllDay の date 変換にも使う)。 */
  timeZone: string;
  /**
   * 指定時のみ body に含める (undefined は「未指定」= Google のデフォルト = 未設定)。
   * patch と違い「空文字でクリア」の概念は無い — 作成時に消すべき既存値が無いため
   * (2026-07-29 全項目入力)。
   */
  location?: string;
  description?: string;
  /** 予定あり/予定なし (2026-12-06)。undefined なら body に含めない (= Google の既定の「予定あり」) */
  transparency?: EventTransparency;
  /**
   * true なら start/end を `date` (終日) 形式で送る (2026-07-29 全項目入力)。
   * false/未指定は従来どおり `dateTime` (時刻予定)。
   */
  isAllDay?: boolean;
  /**
   * `outOfOffice` なら Google の「不在」予定として作る。終日とは併用できない (呼び出し側の
   * 検証で弾く)。Google が拒否した場合 (primary 以外のカレンダー等) は黙って通常の予定に
   * 落とさず、そのままエラーとして伝える ―― 利用者が選んだ種別を勝手に変えないため。
   */
  eventType?: "outOfOffice";
  outOfOffice?: { autoDeclineMode: OutOfOfficeAutoDecline; declineMessage?: string };
  /**
   * ゲストへの通知 (2026-07-31)。patchEventTime / deleteEvent とまったく同じ理由で
   * **optional にしない** ―― 省略できる形にした瞬間に「うっかり付け忘れて Google の
   * 未文書の既定に落ちる」が復活する。呼び出し側 (core/create-event.ts) に必ず決めさせる。
   */
  sendUpdates: EventSendUpdates;
}

/**
 * `events.insert` で新規予定を作成する。patch-event.ts の toRfc3339Utc と同じ理由で
 * dateTime は常に UTC 表記 (`Date#toISOString()`) + timeZone 併記で送る。終日予定は
 * patchEventTime と同じく `date` (toDateOnly、endMs は排他的) に変換して送る。
 * location/description は undefined ならキー自体を body に含めない (JSON.stringify が
 * undefined なプロパティを省略する挙動をそのまま利用、patchEventTime と同じ流儀)。
 * 呼び出し元 (core/create-event.ts) が status を見て
 * 401 リトライ判定とエラー変換を行うため、ここでは response をそのまま返し throw しない
 * (patchEventTime と同じ層分担)。
 *
 * `sendUpdates` は**常にクエリに載せる** (2026-07-31)。events.insert にも同名のパラメータが
 * あり、省略時の既定は patch/delete と同じく文書化されていない ―― それまでここは一切
 * 付けておらず、「この層では必ず値が入る」という不変条件がこの関数で破れていた。
 */
export async function createEvent(
  fetchFn: typeof fetch,
  accessToken: string,
  params: CreateEventParams,
): Promise<Response> {
  const url = `${CALENDAR_BASE}/${encodeURIComponent(params.calendarId)}/events?sendUpdates=${params.sendUpdates}`;
  const start = params.isAllDay
    ? { date: toDateOnly(params.startMs, params.timeZone) }
    : { dateTime: toRfc3339Utc(params.startMs), timeZone: params.timeZone };
  const end = params.isAllDay
    ? { date: toDateOnly(params.endMs, params.timeZone) }
    : { dateTime: toRfc3339Utc(params.endMs), timeZone: params.timeZone };
  return fetchFn(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      summary: params.title,
      start,
      end,
      location: params.location,
      description: params.description,
      transparency: params.transparency,
      ...(params.eventType === "outOfOffice"
        ? {
            eventType: "outOfOffice",
            outOfOfficeProperties: {
              autoDeclineMode:
                params.outOfOffice?.autoDeclineMode ?? "declineOnlyNewConflictingInvitations",
              ...(params.outOfOffice?.declineMessage
                ? { declineMessage: params.outOfOffice.declineMessage }
                : {}),
            },
          }
        : {}),
    }),
  });
}
