import { Temporal } from "@js-temporal/polyfill";
import type { GoogleEventDTO } from "@kichijitsu/shared";
import type { EventSeries, InstanceOverride } from "../model/series";
import { instanceId } from "../model/series";
import type {
  AllDayOccurrence,
  EventAttendee,
  EventReminders,
  EventTransparency,
  Occurrence,
} from "../model/types";

/**
 * Google Calendar の event DTO を kichijitsu のローカルモデルへ変換する純関数層。
 * サーバー (apps/sync) はイベント本体を保存しない設計のため、正規化・展開の
 * 責務は全てこことその先 (expandSeries) がクライアント側で負う。
 *
 * id 規則(マルチアカウント対応 2026-07-19): Google 由来は全て
 * `g:<accountId>:<calendarId>:<event.id>`。同じ予定が複数のカレンダーに
 * 同じ event.id で現れうる(共有予定・他人のカレンダーへの招待コピー等)ため、
 * event.id 単体では衝突する — (accountId, calendarId) をキーに含めて防ぐ。
 * - 単発 occurrence: `g:<accountId>:<calendarId>:<event.id>`
 * - シリーズ (繰り返しの親): 同上 (親自身の id がそのままシリーズ id)
 * - 例外インスタンスの override: seriesId は `g:<accountId>:<calendarId>:<recurringEventId>`、
 *   override 自身の id は instanceId() 規則 (`${seriesId}:${originalStartMs}`)
 *
 * 個々のイベント変換は失敗しても throw しない: 1件の異常が同期全体を
 * 巻き込まないよう、失敗したイベント/行は console.warn してスキップする。
 */
export interface MappedSync {
  series: EventSeries[];
  overrides: InstanceOverride[];
  singles: Occurrence[];
  /** 単発イベントが cancelled になった場合の occurrence id */
  deletedSingleIds: string[];
  /** 終日の単発イベント (start.date のみ、繰り返しではない) */
  allDays: AllDayOccurrence[];
  /** 終日イベントが cancelled になった場合の AllDayOccurrence id */
  deletedAllDayIds: string[];
  /**
   * 繰り返しの親イベントが cancelled になった場合の EventSeries id (2026-07-28)。
   * 差分同期の削除通知は `{ id, status: "cancelled" }` だけで recurrence を持たないため、
   * 「消えたのが単発か終日か繰り返しの親か」は mapGoogleEvents からは判別できない。
   * deletedSingleIds/deletedAllDayIds と同じ id が入るのが通常で、実際に該当する
   * ストアの delete だけが効き、残りは no-op になる。
   */
  deletedSeriesIds: string[];
  /**
   * 終日の繰り返し(親 + その例外インスタンス)でスキップした件数。
   * 終日の繰り返し展開は初版未対応なため(通常の単発終日イベントは
   * allDays に変換されるので、この件数には含まれない)
   */
  skippedAllDayRecurring: number;
}

/** mapGoogleEvents の呼び出しごとのコンテキスト: どのアカウント・どのカレンダーの同期か */
export interface MapGoogleContext {
  accountId: string;
  calendarId: string;
  /** カレンダー自体の色 (Google の backgroundColor)。イベント個別 colorId が無いときのフォールバック */
  defaultColor?: string;
}

/** id 規則: `g:<accountId>:<calendarId>:<eventId>` */
function eventKey(ctx: MapGoogleContext, eventId: string): string {
  return `g:${ctx.accountId}:${ctx.calendarId}:${eventId}`;
}

/**
 * Google Calendar のイベント色 (colorId "1".."11") から kichijitsu の hex へのマップ。
 * 値は Google Calendar の公式パレットに準拠 (アプリの既存 COLORS 系統に近い色相)。
 */
export const GOOGLE_COLOR_MAP: Record<string, string> = {
  "1": "#7986cb", // Lavender
  "2": "#33b679", // Sage
  "3": "#8e24aa", // Grape
  "4": "#e67c73", // Flamingo
  "5": "#f6bf26", // Banana
  "6": "#f4511e", // Tangerine
  "7": "#039be5", // Peacock
  "8": "#616161", // Graphite
  "9": "#3f51b5", // Blueberry
  "10": "#0b8043", // Basil
  "11": "#d50000", // Tomato
};
const DEFAULT_COLOR = "#3b82f6";

/**
 * apps/sync (block-reconcile.ts) が mirror イベントに立てる extendedProperties.private
 * のキー/値。同じ名前の定数・判定関数がサーバー側にもあるが、web はサーバー内部
 * モジュールに依存しない設計 (protocol.ts の DTO 越しにしか通信しない) のため、
 * ここに同じロジックを複製する。
 */
const MIRROR_MARKER_KEY = "kichijitsuMirror";
const MIRROR_MARKER_VALUE = "1";

/**
 * event が「自動生成された Busy ブロック (mirror)」かどうか。true なら
 * buildSingle/buildAllDay が occurrence.isMirror = true を立て、UI (EventBlock.tsx)
 * が「自動」印を出す。
 *
 * mirror は buildMirrorEventBody (apps/sync/src/core/block-reconcile.ts) が作る
 * 素の単発イベント (recurrence も recurringEventId も付かない) なので、実際に
 * このフラグが乗る occurrence 生成パスは buildSingle と buildAllDay の2つのみ
 * (mirror が繰り返しイベントになることは無いため buildSeries/buildOverride 側には
 * 意図的に付けていない)。
 */
function isMirrorEvent(event: GoogleEventDTO): boolean {
  return event.extendedProperties?.private?.[MIRROR_MARKER_KEY] === MIRROR_MARKER_VALUE;
}

/**
 * event が Google の「不在」予定 (eventType==='outOfOffice') かどうか。true なら
 * buildSingle/buildAllDay が occurrence.isOutOfOffice = true を立て、UI (DayColumn.tsx) が
 * 通常の予定カードの代わりに専用レールへ振り分ける(不在レール表示、2026-07-22)。
 *
 * 繰り返しの不在予定 (buildSeries/buildOverride、2026-07-22 バグ修正) にも同じ判定を使う:
 * buildSeries は EventSeries.isOutOfOffice、buildOverride は InstanceOverride.patch.isOutOfOffice
 * を立て、展開時 (expandSeries) にシリーズ→occurrence へ引き継ぐ (hasCustomColor と同じ流儀)。
 * 単発 (buildSingle/buildAllDay) と繰り返し (buildSeries/buildOverride) の4パス全てで
 * このフラグを使うため、ここでの判定は event 単体を見るだけで完結する (呼び出し側の
 * 単発/繰り返しの分岐と独立)。
 */
function isOutOfOfficeEvent(event: GoogleEventDTO): boolean {
  return event.eventType === "outOfOffice";
}

/**
 * event が Google の「勤務場所」予定 (eventType==='workingLocation') かどうか。true なら
 * buildSingle/buildAllDay/buildSeries/buildOverride が occurrence.isWorkingLocation = true を
 * 立てる(isOutOfOfficeEvent と全く同じ4パス・同じフォールバック伝播、model/types.ts の
 * Occurrence.isWorkingLocation コメント参照)。
 *
 * isOutOfOffice と違い、このフラグは専用レールへの分離には使わない(UI 側は通常の
 * カード/バーとして packColumns/packDayBars の行詰めに乗せたうえで、控えめな見た目
 * (色チップ・左ボーダー・背景なしの薄墨小テキスト)に差し替えるだけ ―― ユーザー要望
 * 「主張しすぎ。他の予定を邪魔しないくらいに」)。
 */
function isWorkingLocationEvent(event: GoogleEventDTO): boolean {
  return event.eventType === "workingLocation";
}

/**
 * 参加ステータス表示 (RSVP、2026-07-22)。GoogleEventDTO の派生フィールド
 * (selfResponseStatus/isOrganizer/hasConference、および会議参加 URL の conferenceUrl
 * 2026-07-25) を、値がある分だけスプレッドできるオブジェクトの断片にまとめる。
 * isMirror/isOutOfOffice と同じ「値が無ければキー自体を持たせない」流儀を複数
 * フィールドぶん都度書くと冗長なため、ここに1箇所へ集約した。
 * buildSingle/buildAllDay/buildSeries の返り値と buildOverride の patch の両方から使う
 * (patch 側は明示的に「セットしないときはキー省略」を要求するため、この関数の出力を
 * そのまま Object.assign 的にスプレッドするだけで両方の要求を満たせる)。
 *
 * conferenceUrl は hasConference と対で届く値 (packages/shared の GoogleEventDTO 参照) なので
 * 同じ断片に含める ―― これにより単発/終日/シリーズ/例外インスタンスの4パス全てへ、
 * hasConference と全く同じ経路で伝播する。
 */
function rsvpFields(event: GoogleEventDTO): {
  responseStatus?: "accepted" | "declined" | "tentative" | "needsAction";
  isOrganizer?: boolean;
  hasConference?: boolean;
  conferenceUrl?: string;
  attendees?: EventAttendee[];
  attendeesOmitted?: boolean;
} {
  return {
    ...(event.selfResponseStatus ? { responseStatus: event.selfResponseStatus } : {}),
    ...(event.isOrganizer ? { isOrganizer: true as const } : {}),
    ...(event.hasConference ? { hasConference: true as const } : {}),
    ...(event.conferenceUrl ? { conferenceUrl: event.conferenceUrl } : {}),
    // 参加者一覧 (2026-07-30)。selfResponseStatus/isOrganizer はこの配列から Google 側で
    // 導かれた派生値なので、同じ断片で運ぶのが素直(4パス全てへ同じ経路で伝播する)。
    // 空配列は「参加者なし」と同じ意味なので、キー自体を持たせない。
    ...(event.attendees && event.attendees.length > 0 ? { attendees: event.attendees } : {}),
    ...(event.attendeesOmitted ? { attendeesOmitted: true as const } : {}),
  };
}

/**
 * 予定ごとのリマインダー設定 (2026-07-31) を、値がある分だけスプレッドできる断片にする。
 *
 * rsvpFields と分けてあるのは、**行き先が違う**から: rsvpFields は buildSingle / buildAllDay /
 * buildSeries / buildOverride の4パス全てに流すが、リマインダーは終日予定 (buildAllDay) には
 * 流さない ―― 終日予定には「何分前」の基準になる時刻が無く通知の対象外なので
 * (reminderSchedule.ts の isReminderTarget)、読む側のいない値を全端末の IndexedDB に
 * 積むことになる。終日予定にも通知を出すことにした時点で buildAllDay にも足せばよい。
 *
 * `{ minutes: [] }` (= リマインダーを1つも設定していない) は falsy ではないのでそのまま通る。
 * キーごと落とすのは event.reminders 自体が来なかったとき (削除通知や旧サーバー) だけ。
 */
function reminderFields(event: GoogleEventDTO): { reminders?: EventReminders } {
  return event.reminders ? { reminders: event.reminders } : {};
}

/**
 * 予定あり/予定なし (2026-12-06) を、値がある分だけスプレッドできる断片にする。
 * **"transparent" (予定なし) のときだけ載せる** ―― 予定ありは Google の既定で、Google も
 * 省略して返す。4パス (単発/終日/シリーズ/例外インスタンス) 全てに流す。
 * 例外インスタンスだけは buildOverride が常に明示する (InstanceOverride.patch.transparency 参照)。
 */
function transparencyFields(event: GoogleEventDTO): { transparency?: EventTransparency } {
  return event.transparency === "transparent" ? { transparency: "transparent" } : {};
}

/**
 * 色の決定順位: イベント個別 colorId があればそれ(Google 公式パレット)、
 * 無ければカレンダー自体の色 (ctx.defaultColor、Google の backgroundColor)、
 * それも無ければ最終フォールバックの DEFAULT_COLOR。
 * colorId が未知の値の場合もカレンダー色へフォールバックする(決め打ちの
 * DEFAULT_COLOR よりカレンダー色の方がユーザーの意図に近いため)。
 *
 * hasCustomColor: colorId が Google 公式パレットに実際にマップされ、
 * イベント個別色が使われたケースだけ true。ここで焼き込む color は同期時点の
 * スナップショットに過ぎず (カレンダー一覧取得が同期より後だと ctx.defaultColor が
 * 未定義でズレる)、表示側 (eventColors.ts の resolveDisplayColor) は hasCustomColor が
 * false の occurrence を render 時に calendarLookup のカレンダー色で上書きする。
 * colorId が未知の値のときも false のままにする(その場合の color は個別色ではなく
 * カレンダー色/デフォルトのフォールバックなので、表示側で再解決させたほうが正しい)。
 */
function colorFor(
  colorId: string | undefined,
  ctx: MapGoogleContext,
): { color: string; hasCustomColor: boolean } {
  if (colorId) {
    const mapped = GOOGLE_COLOR_MAP[colorId];
    if (mapped) return { color: mapped, hasCustomColor: true };
  }
  return { color: ctx.defaultColor ?? DEFAULT_COLOR, hasCustomColor: false };
}

function durationMinutesBetween(startIso: string, endIso: string): number {
  const startMs = Temporal.Instant.from(startIso).epochMilliseconds;
  const endMs = Temporal.Instant.from(endIso).epochMilliseconds;
  return (endMs - startMs) / 60_000;
}

/** "20260720T100000Z" (UTC) または "20260720T100000" (timeZone のローカル壁時計) を epoch ms に */
function parseExdateValue(value: string, timeZone: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(value);
  if (!m) {
    throw new Error(`unrecognized EXDATE value: "${value}"`);
  }
  const [, y, mo, d, h, mi, s, z] = m;
  const fields = {
    year: Number(y),
    month: Number(mo),
    day: Number(d),
    hour: Number(h),
    minute: Number(mi),
    second: Number(s),
  };
  if (z) {
    return Temporal.ZonedDateTime.from({ timeZone: "UTC", ...fields }).toInstant()
      .epochMilliseconds;
  }
  return Temporal.PlainDateTime.from(fields).toZonedDateTime(timeZone).epochMilliseconds;
}

/**
 * "EXDATE;TZID=Asia/Tokyo:20260720T100000" や "EXDATE:20260720T100000Z"、
 * カンマ区切りの複数値に対応する。
 */
function parseExdateLine(line: string, defaultTimeZone: string): number[] {
  const colonIdx = line.indexOf(":");
  if (colonIdx === -1) {
    throw new Error(`no ':' in EXDATE line: "${line}"`);
  }
  const header = line.slice(0, colonIdx);
  const valuesRaw = line.slice(colonIdx + 1);
  const tzidMatch = /;TZID=([^;]+)/.exec(header);
  const timeZone = tzidMatch ? tzidMatch[1] : defaultTimeZone;

  const values = valuesRaw
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  if (values.length === 0) {
    throw new Error(`EXDATE line has no values: "${line}"`);
  }
  return values.map((v) => parseExdateValue(v, timeZone));
}

function originalStartMsOf(event: GoogleEventDTO): number {
  const ost = event.originalStartTime;
  if (!ost) {
    throw new Error(`event ${event.id} is an exception instance but has no originalStartTime`);
  }
  if (ost.dateTime) {
    return Temporal.Instant.from(ost.dateTime).epochMilliseconds;
  }
  if (ost.date) {
    const timeZone = ost.timeZone ?? "UTC";
    return Temporal.PlainDate.from(ost.date).toZonedDateTime(timeZone).epochMilliseconds;
  }
  throw new Error(`event ${event.id} originalStartTime has neither dateTime nor date`);
}

/** 繰り返しの親イベント → EventSeries。RRULE 行が見つからなければ null (呼び出し側で warn 済み) */
function buildSeries(event: GoogleEventDTO, ctx: MapGoogleContext): EventSeries | null {
  if (!event.start?.dateTime || !event.end?.dateTime) {
    throw new Error(`series event ${event.id} missing start/end dateTime`);
  }
  const timeZone = event.start.timeZone ?? "UTC";
  const dtstartIso = event.start.dateTime.slice(0, 16);
  const durationMin = durationMinutesBetween(event.start.dateTime, event.end.dateTime);

  let rruleLine: string | undefined;
  const exdatesMs: number[] = [];

  for (const line of event.recurrence ?? []) {
    if (line.startsWith("RRULE:")) {
      if (rruleLine !== undefined) {
        console.warn(
          `mapGoogleEvents: event ${event.id} has multiple RRULE lines, ignoring extra: "${line}"`,
        );
        continue;
      }
      rruleLine = line.slice("RRULE:".length);
    } else if (line.startsWith("EXDATE")) {
      try {
        exdatesMs.push(...parseExdateLine(line, timeZone));
      } catch (err) {
        console.warn(
          `mapGoogleEvents: event ${event.id} failed to parse EXDATE line "${line}"`,
          err,
        );
      }
    } else {
      console.warn(
        `mapGoogleEvents: event ${event.id} has unsupported recurrence line, skipping: "${line}"`,
      );
    }
  }

  if (rruleLine === undefined) {
    console.warn(
      `mapGoogleEvents: event ${event.id} has recurrence but no RRULE line, skipping series`,
    );
    return null;
  }

  const { color, hasCustomColor } = colorFor(event.colorId, ctx);

  return {
    id: eventKey(ctx, event.id),
    title: event.summary ?? "(無題)",
    color,
    hasCustomColor,
    source: "google",
    accountId: ctx.accountId,
    calendarId: ctx.calendarId,
    iCalUID: event.iCalUID,
    location: event.location,
    description: event.description,
    ...(event.htmlLink ? { link: { url: event.htmlLink } } : {}),
    dtstartIso,
    timeZone,
    durationMin,
    rrule: rruleLine,
    exdatesMs,
    ...(isOutOfOfficeEvent(event) ? { isOutOfOffice: true } : {}),
    ...(isWorkingLocationEvent(event) ? { isWorkingLocation: true } : {}),
    ...rsvpFields(event),
    ...reminderFields(event),
    ...transparencyFields(event),
  };
}

/** 例外インスタンス (recurringEventId あり) → InstanceOverride */
function buildOverride(event: GoogleEventDTO, ctx: MapGoogleContext): InstanceOverride {
  if (!event.recurringEventId) {
    throw new Error(`override event ${event.id} missing recurringEventId`);
  }
  const seriesId = eventKey(ctx, event.recurringEventId);
  const originalStartMs = originalStartMsOf(event);

  if (event.status === "cancelled") {
    return { id: instanceId(seriesId, originalStartMs), seriesId, originalStartMs, patch: null };
  }

  if (!event.start?.dateTime || !event.end?.dateTime) {
    throw new Error(`override event ${event.id} missing start/end dateTime`);
  }

  const patch: NonNullable<InstanceOverride["patch"]> = {
    startMs: Temporal.Instant.from(event.start.dateTime).epochMilliseconds,
    endMs: Temporal.Instant.from(event.end.dateTime).epochMilliseconds,
  };
  if (event.summary !== undefined) {
    patch.title = event.summary;
  }
  if (event.location !== undefined) {
    patch.location = event.location;
  }
  if (event.description !== undefined) {
    patch.description = event.description;
  }
  if (isOutOfOfficeEvent(event)) {
    patch.isOutOfOffice = true;
  }
  if (isWorkingLocationEvent(event)) {
    patch.isWorkingLocation = true;
  }
  // この回の色。Google はインスタンスごとに colorId を持てる(この回だけ色を変えた/外した場合に、
  // シリーズ側の色へ化けないよう、常に明示する。colorId 無し = カレンダーの色)
  const { color, hasCustomColor } = colorFor(event.colorId, ctx);
  patch.color = color;
  patch.hasCustomColor = hasCustomColor;
  Object.assign(patch, rsvpFields(event), reminderFields(event));
  // 例外インスタンスは「予定あり」も明示する (InstanceOverride.patch.transparency 参照)
  patch.transparency = event.transparency === "transparent" ? "transparent" : "opaque";

  return { id: instanceId(seriesId, originalStartMs), seriesId, originalStartMs, patch };
}

/**
 * 終日の単発イベント → AllDayOccurrence。
 * Google の end.date は排他的 (7/20〜7/21 は実質 7/20 の1日のみ) なので、
 * 内部表現は「1日前倒しした inclusive な endDate」に正規化して保持する。
 * 万一 end.date <= start.date (仕様上あり得ないはずの異常値) の場合は
 * startDate にクランプし、endDate が startDate を下回らないようにする。
 */
function buildAllDay(event: GoogleEventDTO, ctx: MapGoogleContext): AllDayOccurrence {
  if (!event.start?.date || !event.end?.date) {
    throw new Error(`all-day event ${event.id} missing start/end date`);
  }
  const startDate = event.start.date;
  const endDateExclusive = Temporal.PlainDate.from(event.end.date);
  let endDate = endDateExclusive.subtract({ days: 1 }).toString();
  if (Temporal.PlainDate.compare(endDate, startDate) < 0) {
    endDate = startDate;
  }

  const { color, hasCustomColor } = colorFor(event.colorId, ctx);

  return {
    id: eventKey(ctx, event.id),
    seriesId: null,
    title: event.summary ?? "(無題)",
    startDate,
    endDate,
    color,
    hasCustomColor,
    source: "google",
    accountId: ctx.accountId,
    calendarId: ctx.calendarId,
    iCalUID: event.iCalUID,
    location: event.location,
    description: event.description,
    ...(event.htmlLink ? { link: { url: event.htmlLink } } : {}),
    ...(isMirrorEvent(event) ? { isMirror: true } : {}),
    ...(isOutOfOfficeEvent(event) ? { isOutOfOffice: true } : {}),
    ...(isWorkingLocationEvent(event) ? { isWorkingLocation: true } : {}),
    ...rsvpFields(event),
    ...transparencyFields(event),
  };
}

/** 単発イベント → Occurrence。start/end.dateTime は呼び出し側で存在確認済み */
function buildSingle(
  event: GoogleEventDTO,
  startDateTime: string,
  endDateTime: string,
  ctx: MapGoogleContext,
): Occurrence {
  const { color, hasCustomColor } = colorFor(event.colorId, ctx);

  return {
    id: eventKey(ctx, event.id),
    seriesId: null,
    title: event.summary ?? "(無題)",
    startMs: Temporal.Instant.from(startDateTime).epochMilliseconds,
    endMs: Temporal.Instant.from(endDateTime).epochMilliseconds,
    color,
    hasCustomColor,
    source: "google",
    accountId: ctx.accountId,
    calendarId: ctx.calendarId,
    iCalUID: event.iCalUID,
    location: event.location,
    description: event.description,
    ...(event.htmlLink ? { link: { url: event.htmlLink } } : {}),
    ...(isMirrorEvent(event) ? { isMirror: true } : {}),
    ...(isOutOfOfficeEvent(event) ? { isOutOfOffice: true } : {}),
    ...(isWorkingLocationEvent(event) ? { isWorkingLocation: true } : {}),
    ...rsvpFields(event),
    ...reminderFields(event),
    ...transparencyFields(event),
  };
}

export function mapGoogleEvents(events: GoogleEventDTO[], ctx: MapGoogleContext): MappedSync {
  const series: EventSeries[] = [];
  const overrides: InstanceOverride[] = [];
  const singles: Occurrence[] = [];
  const deletedSingleIds: string[] = [];
  const allDays: AllDayOccurrence[] = [];
  const deletedAllDayIds: string[] = [];
  const deletedSeriesIds: string[] = [];
  let skippedAllDayRecurring = 0;

  for (const event of events) {
    try {
      // 終日 (date のみ、dateTime なし)
      const isAllDay = !!event.start?.date && !event.start?.dateTime;
      if (isAllDay) {
        // 終日の繰り返し(親 + その例外インスタンス)は初版未対応のためスキップする。
        // 親を作らない以上、例外インスタンス側も対応する親を持てないため一緒に数える
        if ((event.recurrence && event.recurrence.length > 0) || event.recurringEventId) {
          skippedAllDayRecurring++;
          continue;
        }
        if (event.status === "cancelled") {
          deletedAllDayIds.push(eventKey(ctx, event.id));
          continue;
        }
        allDays.push(buildAllDay(event, ctx));
        continue;
      }

      // --- ここから下は start.date を持たないイベント ---

      /**
       * 削除の判定は start/end に依存する分岐より **前** に置くこと (2026-07-28 バグ修正)。
       *
       * 差分同期 (syncToken) では削除済みイベントが必ず結果に含まれるが、その中身は
       * Google Calendar API の Event resource (status) が明記するとおり保証が薄い:
       *   - "Deleted events are only guaranteed to have the id field populated."
       *   - "Cancelled exceptions are only guaranteed to have values for the id,
       *      recurringEventId and originalStartTime fields populated."
       * つまり削除通知は実質 `{ id, status: "cancelled" }` だけで、**start も end も
       * recurrence も持たない**。
       * 以前はこの判定が「単発の start/end 必須チェック」の後にあったため、削除通知が
       * その早期 continue に吸われて deletedSingleIds に入らず、Google 側やスマホで
       * 消した予定がローカルに残り続けていた(勤務場所の変更は Google が
       * 「古いのを cancelled にして新しいのを作る」形で送るため、変更前後の両方が
       * 残って最も目立っていた)。
       *
       * 逆に、主催者本人のカレンダー上の cancelled は「復元できるように」summary や
       * start を持ったまま届くこともある(同ドキュメント)。どちらの形でも同じ結論に
       * なるよう、start の有無ではなく status だけで削除を判定する。
       */
      if (event.status === "cancelled") {
        // 繰り返しインスタンスのキャンセルだけは「削除」ではなく patch:null の
        // InstanceOverride になる (親シリーズは生きていて、その回だけ消える)。
        // このペイロードには recurringEventId と originalStartTime が付く
        if (event.recurringEventId) {
          overrides.push(buildOverride(event, ctx));
          continue;
        }

        /**
         * 単発か終日かを判別する材料 (start) が無い。mapGoogleEvents は純関数で
         * ストアを参照できないため、**両方のリストに id を入れる**。
         * occurrences / allDayOccurrences は別ストアかつ id が同じ eventKey 規則なので、
         * 「存在しない id を消す」側は IndexedDB の delete でも
         * OccurrenceStore/AllDayStore.remove() でも no-op (applySync.ts 参照)。
         * 取りこぼす方が害が大きいので、空振り前提で両方に入れるのが安全。
         */
        const key = eventKey(ctx, event.id);
        deletedSingleIds.push(key);
        deletedAllDayIds.push(key);
        // 同じ理由で series 側にも入れる。繰り返しの親が削除された場合も
        // `{ id, status: "cancelled" }` しか来ないため recurrence の有無では判別できない
        deletedSeriesIds.push(key);
        continue;
      }

      if (event.recurrence && event.recurrence.length > 0) {
        const built = buildSeries(event, ctx);
        if (built) series.push(built);
        continue;
      }

      if (event.recurringEventId) {
        overrides.push(buildOverride(event, ctx));
        continue;
      }

      // 単発
      if (!event.start?.dateTime || !event.end?.dateTime) {
        console.warn(`mapGoogleEvents: event ${event.id} has no usable start/end, skipping`, event);
        continue;
      }
      singles.push(buildSingle(event, event.start.dateTime, event.end.dateTime, ctx));
    } catch (err) {
      console.warn(`mapGoogleEvents: failed to convert event ${event.id}, skipping`, err);
    }
  }

  if (skippedAllDayRecurring > 0) {
    console.info(
      `mapGoogleEvents: skipped ${skippedAllDayRecurring} recurring all-day event(s) (not supported yet)`,
    );
  }

  return {
    series,
    overrides,
    singles,
    deletedSingleIds,
    allDays,
    deletedAllDayIds,
    deletedSeriesIds,
    skippedAllDayRecurring,
  };
}
