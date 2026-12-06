import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Temporal } from "@js-temporal/polyfill";
import type { GoogleEventDTO } from "@kichijitsu/shared";
import { mapGoogleEvents, type MapGoogleContext } from "./mapGoogle";
import { instanceId } from "../model/series";

function zms(iso: string, timeZone: string): number {
  return Temporal.PlainDateTime.from(iso).toZonedDateTime(timeZone).epochMilliseconds;
}

function baseEvent(overrides: Partial<GoogleEventDTO> = {}): GoogleEventDTO {
  return {
    id: "evt-1",
    status: "confirmed",
    summary: "Test Event",
    start: { dateTime: "2026-07-20T10:00:00+09:00", timeZone: "Asia/Tokyo" },
    end: { dateTime: "2026-07-20T11:00:00+09:00", timeZone: "Asia/Tokyo" },
    ...overrides,
  };
}

/**
 * 差分同期 (syncToken) が返す **削除済みイベントの実際の最小ペイロード**。
 * Google Calendar API の incremental sync では削除は id と status="cancelled" のみが
 * 保証され、start/end/summary/recurrence は付いてこない。baseEvent() は start/end を
 * 必ず持たせてしまい現実の削除通知を再現できないため、専用のヘルパを分けている
 * (この形を通さないテストしか無かったせいで、削除が握りつぶされるバグを
 * 長らく検出できていなかった: 2026-07-28 修正)。
 */
function cancelledEvent(overrides: Partial<GoogleEventDTO> = {}): GoogleEventDTO {
  return { id: "evt-deleted", status: "cancelled", ...overrides };
}

/** テスト全体の既定コンテキスト。マルチアカウント対応の id スコープ検証は専用の describe で行う */
const ctx: MapGoogleContext = { accountId: "acc-1", calendarId: "cal-1" };

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("mapGoogleEvents", () => {
  it("繰り返しの親イベントを EventSeries に変換し、TZID付き EXDATE をパースする", () => {
    const event = baseEvent({
      id: "series-evt",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE", "EXDATE;TZID=Asia/Tokyo:20260720T100000"],
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.series).toHaveLength(1);
    const series = result.series[0];
    expect(series.id).toBe("g:acc-1:cal-1:series-evt");
    expect(series.accountId).toBe("acc-1");
    expect(series.calendarId).toBe("cal-1");
    expect(series.dtstartIso).toBe("2026-07-20T10:00");
    expect(series.timeZone).toBe("Asia/Tokyo");
    expect(series.durationMin).toBe(60);
    expect(series.rrule).toBe("FREQ=WEEKLY;BYDAY=MO,WE");
    expect(series.exdatesMs).toEqual([zms("2026-07-20T10:00", "Asia/Tokyo")]);
    expect(series.source).toBe("google");
    expect(result.overrides).toHaveLength(0);
    expect(result.singles).toHaveLength(0);
  });

  it("UTC (Z サフィックス) の EXDATE もパースする", () => {
    const event = baseEvent({
      id: "series-utc",
      recurrence: ["RRULE:FREQ=DAILY", "EXDATE:20260720T010000Z"],
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.series[0].exdatesMs).toEqual([
      Temporal.ZonedDateTime.from({
        timeZone: "UTC",
        year: 2026,
        month: 7,
        day: 20,
        hour: 1,
        minute: 0,
        second: 0,
      }).toInstant().epochMilliseconds,
    ]);
  });

  it("カンマ区切りの複数 EXDATE 値をパースする", () => {
    const event = baseEvent({
      id: "series-multi",
      recurrence: ["RRULE:FREQ=DAILY", "EXDATE;TZID=Asia/Tokyo:20260720T100000,20260722T100000"],
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.series[0].exdatesMs).toEqual([
      zms("2026-07-20T10:00", "Asia/Tokyo"),
      zms("2026-07-22T10:00", "Asia/Tokyo"),
    ]);
  });

  it("cancelled な例外インスタンスを patch:null の InstanceOverride に変換する", () => {
    const event = baseEvent({
      id: "exception-1",
      status: "cancelled",
      recurringEventId: "series-evt",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: undefined,
      end: undefined,
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.overrides).toHaveLength(1);
    const override = result.overrides[0];
    const originalStartMs = zms("2026-07-27T10:00", "Asia/Tokyo");
    expect(override.seriesId).toBe("g:acc-1:cal-1:series-evt");
    expect(override.originalStartMs).toBe(originalStartMs);
    expect(override.id).toBe(instanceId("g:acc-1:cal-1:series-evt", originalStartMs));
    expect(override.patch).toBeNull();
  });

  /**
   * 削除通知を status だけで判定するようにした後 (2026-07-28) も、繰り返しインスタンスの
   * キャンセルだけは「削除」ではなく patch:null の override であり続けること。
   * Google 曰く cancelled exception で保証されるのは id / recurringEventId /
   * originalStartTime の3つだけなので、その最小形で検証する
   * (親シリーズは生きているので deletedSeriesIds には入れてはいけない)。
   */
  it("最小ペイロードの cancelled な例外インスタンスは削除ではなく patch:null の override になる", () => {
    const event = cancelledEvent({
      id: "series-evt_20260727T010000Z",
      recurringEventId: "series-evt",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.overrides).toHaveLength(1);
    expect(result.overrides[0].patch).toBeNull();
    expect(result.overrides[0].seriesId).toBe("g:acc-1:cal-1:series-evt");
    expect(result.deletedSingleIds).toEqual([]);
    expect(result.deletedAllDayIds).toEqual([]);
    expect(result.deletedSeriesIds).toEqual([]);
  });

  it("時刻変更された例外インスタンスを patch 付き InstanceOverride に変換する", () => {
    const event = baseEvent({
      id: "exception-2",
      recurringEventId: "series-evt",
      summary: "Rescheduled",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T14:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T15:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.overrides).toHaveLength(1);
    const override = result.overrides[0];
    expect(override.patch).toEqual({
      title: "Rescheduled",
      startMs: zms("2026-07-27T14:00", "Asia/Tokyo"),
      endMs: zms("2026-07-27T15:00", "Asia/Tokyo"),
      // colorId が無い例外インスタンスは、カレンダーの色(個別色ではない)を明示する
      color: expect.any(String),
      hasCustomColor: false,
      // 予定ありも明示する (2026-12-06、InstanceOverride.patch.transparency 参照)
      transparency: "opaque",
    });
  });

  it("この回だけ色を変えた例外インスタンスは、その色を個別色として持つ(シリーズの色へ化けない)", () => {
    const event = baseEvent({
      id: "exception-color",
      recurringEventId: "series-evt",
      colorId: "11",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T11:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const patch = mapGoogleEvents([event], ctx).overrides[0].patch;

    expect(patch?.color).toBe("#d50000");
    expect(patch?.hasCustomColor).toBe(true);
  });

  it("単発イベントを Occurrence に変換する", () => {
    const event = baseEvent({
      id: "single-1",
      summary: "Lunch",
      colorId: "5",
      htmlLink: "https://calendar.google.com/event?eid=abc",
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.singles).toHaveLength(1);
    const occ = result.singles[0];
    expect(occ.id).toBe("g:acc-1:cal-1:single-1");
    expect(occ.seriesId).toBeNull();
    expect(occ.title).toBe("Lunch");
    expect(occ.startMs).toBe(zms("2026-07-20T10:00", "Asia/Tokyo"));
    expect(occ.endMs).toBe(zms("2026-07-20T11:00", "Asia/Tokyo"));
    expect(occ.color).toBe("#f6bf26");
    expect(occ.source).toBe("google");
    expect(occ.accountId).toBe("acc-1");
    expect(occ.calendarId).toBe("cal-1");
    expect(occ.link).toEqual({ url: "https://calendar.google.com/event?eid=abc" });
  });

  it("cancelled な単発イベントは deletedSingleIds に入る (start/end 付きで届いた場合)", () => {
    const event = baseEvent({ id: "single-cancelled", status: "cancelled" });

    const result = mapGoogleEvents([event], ctx);

    expect(result.singles).toHaveLength(0);
    expect(result.deletedSingleIds).toEqual(["g:acc-1:cal-1:single-cancelled"]);
  });

  /**
   * 回帰テスト (2026-07-28): 差分同期の削除通知は start/end を持たない。
   * 以前は「単発の start/end 必須チェック」が cancelled 判定より前にあったため、
   * この形の削除が握りつぶされ、Google/スマホ側で消した予定がローカルに残っていた
   * (勤務場所の変更は「古いのを cancelled + 新しいのを作成」で届くので、
   * 変更前と変更後の両方が並んで見えるという症状になっていた)。
   */
  it("start/end を持たない最小ペイロードの削除通知でも deletedSingleIds/deletedAllDayIds に入る", () => {
    const event = cancelledEvent({ id: "deleted-minimal" });

    const result = mapGoogleEvents([event], ctx);

    expect(result.singles).toHaveLength(0);
    expect(result.allDays).toHaveLength(0);
    expect(result.overrides).toHaveLength(0);
    // 単発だったか終日だったかは判別できないため、両方のリストに入れる
    expect(result.deletedSingleIds).toEqual(["g:acc-1:cal-1:deleted-minimal"]);
    expect(result.deletedAllDayIds).toEqual(["g:acc-1:cal-1:deleted-minimal"]);
    expect(result.deletedSeriesIds).toEqual(["g:acc-1:cal-1:deleted-minimal"]);
  });

  it("最小ペイロードの削除通知を warn でスキップしない (以前は start/end 無しとして捨てられていた)", () => {
    const result = mapGoogleEvents([cancelledEvent({ id: "deleted-minimal" })], ctx);

    expect(result.deletedSingleIds).toHaveLength(1);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("削除通知と新規作成が同じ応答に混ざっていても、両方正しく処理する (勤務場所の変更の実際の形)", () => {
    // Google は勤務場所の変更を「古い workingLocation を cancelled にして、新しいものを作る」
    // 形で送ってくる。修正前は cancelled 側だけが握りつぶされ、両方が残っていた
    const events: GoogleEventDTO[] = [
      cancelledEvent({ id: "wl-old" }),
      baseEvent({ id: "wl-new", summary: "オフィス", eventType: "workingLocation" }),
    ];

    const result = mapGoogleEvents(events, ctx);

    expect(result.deletedSingleIds).toEqual(["g:acc-1:cal-1:wl-old"]);
    expect(result.singles).toHaveLength(1);
    expect(result.singles[0].id).toBe("g:acc-1:cal-1:wl-new");
    expect(result.singles[0].isWorkingLocation).toBe(true);
  });

  it("終日の単発イベント (start.date のみ) は AllDayOccurrence に変換する (end.date は排他的→inclusive に正規化)", () => {
    const event = baseEvent({
      id: "allday-1",
      summary: "海の日",
      colorId: "11",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" }, // 排他的: 実質 7/20 のみの1日イベント
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.singles).toHaveLength(0);
    expect(result.series).toHaveLength(0);
    expect(result.allDays).toHaveLength(1);
    const allDay = result.allDays[0];
    expect(allDay.id).toBe("g:acc-1:cal-1:allday-1");
    expect(allDay.seriesId).toBeNull();
    expect(allDay.title).toBe("海の日");
    expect(allDay.startDate).toBe("2026-07-20");
    expect(allDay.endDate).toBe("2026-07-20"); // inclusive 化: 排他的な7/21ではなく7/20
    expect(allDay.color).toBe("#d50000");
    expect(allDay.source).toBe("google");
    expect(allDay.accountId).toBe("acc-1");
    expect(allDay.calendarId).toBe("cal-1");
    expect(result.skippedAllDayRecurring).toBe(0);
  });

  it("複数日にまたがる終日イベントの end.date を inclusive な endDate に正規化する", () => {
    const event = baseEvent({
      id: "allday-multiday",
      start: { date: "2026-08-08" },
      end: { date: "2026-08-11" }, // 排他的: 8/8, 8/9, 8/10 の3日間 (8/11 は含まない)
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.allDays).toHaveLength(1);
    expect(result.allDays[0].startDate).toBe("2026-08-08");
    expect(result.allDays[0].endDate).toBe("2026-08-10");
  });

  it("cancelled な終日イベントは deletedAllDayIds に入る", () => {
    const event = baseEvent({
      id: "allday-cancelled",
      status: "cancelled",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.allDays).toHaveLength(0);
    expect(result.deletedAllDayIds).toEqual(["g:acc-1:cal-1:allday-cancelled"]);
  });

  it("終日の繰り返し親 (recurrence あり + start.date) は skippedAllDayRecurring をインクリメントしてスキップする", () => {
    const event = baseEvent({
      id: "allday-series",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
      recurrence: ["RRULE:FREQ=YEARLY"],
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.series).toHaveLength(0);
    expect(result.allDays).toHaveLength(0);
    expect(result.skippedAllDayRecurring).toBe(1);
    expect(console.info).toHaveBeenCalled();
  });

  it("終日の繰り返し例外インスタンス (recurringEventId + start.date) も skippedAllDayRecurring に数える", () => {
    const event = baseEvent({
      id: "allday-exception",
      recurringEventId: "allday-series",
      start: { date: "2026-07-27" },
      end: { date: "2026-07-28" },
      originalStartTime: { date: "2026-07-20" },
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.overrides).toHaveLength(0);
    expect(result.allDays).toHaveLength(0);
    expect(result.skippedAllDayRecurring).toBe(1);
  });

  it("未対応の recurrence 行 (RDATE 等) は行単位でスキップし、RRULE は活かす", () => {
    const event = baseEvent({
      id: "series-rdate",
      recurrence: ["RRULE:FREQ=DAILY", "RDATE:20260801T100000Z"],
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.series).toHaveLength(1);
    expect(result.series[0].rrule).toBe("FREQ=DAILY");
    expect(console.warn).toHaveBeenCalled();
  });

  it("RRULE 行が無い recurrence は series ごとスキップする (warn する)", () => {
    const event = baseEvent({
      id: "series-no-rrule",
      recurrence: ["EXDATE;TZID=Asia/Tokyo:20260720T100000"],
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.series).toHaveLength(0);
    expect(console.warn).toHaveBeenCalled();
  });

  it("壊れた EXDATE 値は行単位でスキップし、シリーズ自体は変換を続ける", () => {
    const event = baseEvent({
      id: "series-bad-exdate",
      recurrence: ["RRULE:FREQ=DAILY", "EXDATE;TZID=Asia/Tokyo:not-a-date"],
    });

    const result = mapGoogleEvents([event], ctx);

    expect(result.series).toHaveLength(1);
    expect(result.series[0].exdatesMs).toEqual([]);
    expect(console.warn).toHaveBeenCalled();
  });

  it("1件の変換失敗は他のイベントを巻き込まない", () => {
    const broken = baseEvent({
      id: "broken-exception",
      recurringEventId: "series-evt",
      originalStartTime: undefined,
    });
    const healthy = baseEvent({ id: "healthy-single" });

    const result = mapGoogleEvents([broken, healthy], ctx);

    expect(result.overrides).toHaveLength(0);
    expect(result.singles).toHaveLength(1);
    expect(result.singles[0].id).toBe("g:acc-1:cal-1:healthy-single");
    expect(console.warn).toHaveBeenCalled();
  });
});

describe("mapGoogleEvents: id スコープ (マルチアカウント/マルチカレンダー)", () => {
  it("同じ event.id でも (accountId, calendarId) が違えば別 occurrence id になる(共有予定の衝突対策)", () => {
    const event = baseEvent({ id: "shared-evt" });

    const resultA = mapGoogleEvents([event], { accountId: "acc-1", calendarId: "cal-1" });
    const resultB = mapGoogleEvents([event], { accountId: "acc-1", calendarId: "cal-2" });
    const resultC = mapGoogleEvents([event], { accountId: "acc-2", calendarId: "cal-1" });

    expect(resultA.singles[0].id).toBe("g:acc-1:cal-1:shared-evt");
    expect(resultB.singles[0].id).toBe("g:acc-1:cal-2:shared-evt");
    expect(resultC.singles[0].id).toBe("g:acc-2:cal-1:shared-evt");
    const ids = [resultA, resultB, resultC].map((r) => r.singles[0].id);
    expect(new Set(ids).size).toBe(3);
  });

  it("シリーズの id・override の seriesId も (accountId, calendarId) でスコープされる", () => {
    const series = baseEvent({ id: "series-shared", recurrence: ["RRULE:FREQ=DAILY"] });
    const exception = baseEvent({
      id: "exception-shared",
      recurringEventId: "series-shared",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T14:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T15:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const result = mapGoogleEvents([series, exception], {
      accountId: "acc-1",
      calendarId: "cal-2",
    });

    expect(result.series[0].id).toBe("g:acc-1:cal-2:series-shared");
    expect(result.overrides[0].seriesId).toBe("g:acc-1:cal-2:series-shared");
  });
});

describe("mapGoogleEvents: 色フォールバック", () => {
  it("colorId があれば Google 公式パレットの色を使う(カレンダー色より優先)", () => {
    const event = baseEvent({ id: "colored", colorId: "11" });

    const result = mapGoogleEvents([event], { ...ctx, defaultColor: "#123456" });

    expect(result.singles[0].color).toBe("#d50000"); // colorId '11' = Tomato
  });

  it("colorId が無ければカレンダーの backgroundColor (defaultColor) を使う", () => {
    const event = baseEvent({ id: "no-color-id" });

    const result = mapGoogleEvents([event], { ...ctx, defaultColor: "#123456" });

    expect(result.singles[0].color).toBe("#123456");
  });

  it("colorId が未知の値でもカレンダー色へフォールバックする(決め打ちの既定色にはしない)", () => {
    const event = baseEvent({ id: "unknown-color-id", colorId: "999" });

    const result = mapGoogleEvents([event], { ...ctx, defaultColor: "#123456" });

    expect(result.singles[0].color).toBe("#123456");
  });

  it("colorId も defaultColor も無ければ最終フォールバック色になる", () => {
    const event = baseEvent({ id: "no-color-at-all" });

    const result = mapGoogleEvents([event], ctx); // defaultColor 未指定

    expect(result.singles[0].color).toBe("#3b82f6");
  });
});

describe("mapGoogleEvents: hasCustomColor (表示色バグ修正 2026-07-20)", () => {
  it("colorId が Google 公式パレットに実際にマップされた単発イベントは hasCustomColor: true", () => {
    const event = baseEvent({ id: "single-colored", colorId: "11" });

    const result = mapGoogleEvents([event], { ...ctx, defaultColor: "#123456" });

    expect(result.singles[0].hasCustomColor).toBe(true);
  });

  it("colorId が無い単発イベントは hasCustomColor: false(ctx.defaultColor 未定義でも表示側で再解決させるため)", () => {
    const event = baseEvent({ id: "single-no-color-id" });

    const result = mapGoogleEvents([event], ctx); // defaultColor 未指定 → DEFAULT_COLOR 焼き込み

    expect(result.singles[0].hasCustomColor).toBe(false);
  });

  it("colorId が未知の値の単発イベントも hasCustomColor: false(実際には個別色を使えていないため)", () => {
    const event = baseEvent({ id: "single-unknown-color-id", colorId: "999" });

    const result = mapGoogleEvents([event], { ...ctx, defaultColor: "#123456" });

    expect(result.singles[0].hasCustomColor).toBe(false);
  });

  it("colorId ありのシリーズ・終日イベントも hasCustomColor: true になる", () => {
    const series = baseEvent({
      id: "series-colored",
      colorId: "5",
      recurrence: ["RRULE:FREQ=WEEKLY"],
    });
    const allDay = baseEvent({
      id: "allday-colored",
      colorId: "2",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
    });

    const result = mapGoogleEvents([series, allDay], ctx);

    expect(result.series[0].hasCustomColor).toBe(true);
    expect(result.allDays[0].hasCustomColor).toBe(true);
  });

  it("colorId 無しのシリーズ・終日イベントは hasCustomColor: false", () => {
    const series = baseEvent({ id: "series-no-color", recurrence: ["RRULE:FREQ=WEEKLY"] });
    const allDay = baseEvent({
      id: "allday-no-color",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
    });

    const result = mapGoogleEvents([series, allDay], { ...ctx, defaultColor: "#123456" });

    expect(result.series[0].hasCustomColor).toBe(false);
    expect(result.allDays[0].hasCustomColor).toBe(false);
  });
});

describe("mapGoogleEvents: location / description の取り込み", () => {
  it("単発イベント・シリーズの location/description を写す", () => {
    const single = baseEvent({
      id: "single-with-location",
      location: "会議室A",
      description: "<p>資料は事前に共有します</p>",
    });
    const series = baseEvent({
      id: "series-with-location",
      recurrence: ["RRULE:FREQ=WEEKLY"],
      location: "オンライン (Google Meet)",
      description: "毎週の定例",
    });

    const result = mapGoogleEvents([single, series], ctx);

    expect(result.singles[0].location).toBe("会議室A");
    expect(result.singles[0].description).toBe("<p>資料は事前に共有します</p>");
    expect(result.series[0].location).toBe("オンライン (Google Meet)");
    expect(result.series[0].description).toBe("毎週の定例");
  });

  it("location/description が無いイベントは undefined のまま。例外インスタンスは指定があるときだけ patch に入る", () => {
    const plain = baseEvent({ id: "plain-single" });
    const exceptionWithLocation = baseEvent({
      id: "exception-with-location",
      recurringEventId: "series-evt",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T14:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T15:00:00+09:00", timeZone: "Asia/Tokyo" },
      location: "会議室B",
    });
    const exceptionWithoutLocation = baseEvent({
      id: "exception-without-location",
      recurringEventId: "series-evt",
      originalStartTime: { dateTime: "2026-08-03T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-08-03T14:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-08-03T15:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const result = mapGoogleEvents([plain, exceptionWithLocation, exceptionWithoutLocation], ctx);

    expect(result.singles[0].location).toBeUndefined();
    expect(result.singles[0].description).toBeUndefined();
    expect(result.overrides[0].patch).toMatchObject({ location: "会議室B" });
    expect(result.overrides[1].patch).not.toHaveProperty("location");
    expect(result.overrides[1].patch).not.toHaveProperty("description");
  });
});

describe("mapGoogleEvents: iCalUID の取り込み (フェーズ5 重複集約キー)", () => {
  it("単発イベント・シリーズの iCalUID を occurrence/series に写す", () => {
    const single = baseEvent({ id: "single-with-uid", iCalUID: "uid-single@google.com" });
    const series = baseEvent({
      id: "series-with-uid",
      recurrence: ["RRULE:FREQ=WEEKLY"],
      iCalUID: "uid-series@google.com",
    });

    const result = mapGoogleEvents([single, series], ctx);

    expect(result.singles[0].iCalUID).toBe("uid-single@google.com");
    expect(result.series[0].iCalUID).toBe("uid-series@google.com");
  });

  it("iCalUID が無いイベントは undefined のまま", () => {
    const single = baseEvent({ id: "single-without-uid" });

    const result = mapGoogleEvents([single], ctx);

    expect(result.singles[0].iCalUID).toBeUndefined();
  });
});

describe("mapGoogleEvents: isMirror (カレンダーブロック機能の自動生成印、第5段階)", () => {
  it("extendedProperties.private.kichijitsuMirror='1' の単発イベントは isMirror: true になる", () => {
    const mirror = baseEvent({
      id: "mirror-single",
      summary: "予定あり",
      extendedProperties: { private: { kichijitsuMirror: "1" } },
    });

    const result = mapGoogleEvents([mirror], ctx);

    expect(result.singles[0].isMirror).toBe(true);
  });

  it("extendedProperties が無い単発イベントは isMirror: undefined のまま", () => {
    const plain = baseEvent({ id: "plain-single" });

    const result = mapGoogleEvents([plain], ctx);

    expect(result.singles[0].isMirror).toBeUndefined();
  });

  it("kichijitsuMirror が '1' 以外の値の単発イベントは isMirror: undefined のまま", () => {
    const notMirror = baseEvent({
      id: "not-mirror-single",
      extendedProperties: { private: { kichijitsuMirror: "0" } },
    });
    const otherKey = baseEvent({
      id: "other-key-single",
      extendedProperties: { private: { someOtherFlag: "1" } },
    });

    const result = mapGoogleEvents([notMirror, otherKey], ctx);

    expect(result.singles[0].isMirror).toBeUndefined();
    expect(result.singles[1].isMirror).toBeUndefined();
  });

  it("mirror の終日イベント (start.date のみ) も isMirror: true になる", () => {
    const mirrorAllDay = baseEvent({
      id: "mirror-allday",
      summary: "予定あり",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
      extendedProperties: { private: { kichijitsuMirror: "1" } },
    });

    const result = mapGoogleEvents([mirrorAllDay], ctx);

    expect(result.allDays).toHaveLength(1);
    expect(result.allDays[0].isMirror).toBe(true);
  });

  it("extendedProperties が無い終日イベントは isMirror: undefined のまま", () => {
    const plainAllDay = baseEvent({
      id: "plain-allday",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
    });

    const result = mapGoogleEvents([plainAllDay], ctx);

    expect(result.allDays[0].isMirror).toBeUndefined();
  });
});

describe("mapGoogleEvents: isOutOfOffice (不在レール表示、2026-07-22)", () => {
  it("eventType==='outOfOffice' の単発イベントは isOutOfOffice: true になる", () => {
    const ooo = baseEvent({ id: "ooo-single", summary: "休暇中", eventType: "outOfOffice" });

    const result = mapGoogleEvents([ooo], ctx);

    expect(result.singles[0].isOutOfOffice).toBe(true);
  });

  it("eventType が無い/'default' の単発イベントは isOutOfOffice: undefined のまま", () => {
    const noType = baseEvent({ id: "no-type-single" });
    const defaultType = baseEvent({ id: "default-type-single", eventType: "default" });

    const result = mapGoogleEvents([noType, defaultType], ctx);

    expect(result.singles[0].isOutOfOffice).toBeUndefined();
    expect(result.singles[1].isOutOfOffice).toBeUndefined();
  });

  it("eventType==='outOfOffice' の終日イベント (start.date のみ) も isOutOfOffice: true になる", () => {
    const oooAllDay = baseEvent({
      id: "ooo-allday",
      summary: "休暇中",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-22" },
      eventType: "outOfOffice",
    });

    const result = mapGoogleEvents([oooAllDay], ctx);

    expect(result.allDays).toHaveLength(1);
    expect(result.allDays[0].isOutOfOffice).toBe(true);
  });

  it("eventType が無い終日イベントは isOutOfOffice: undefined のまま", () => {
    const plainAllDay = baseEvent({
      id: "plain-allday-2",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
    });

    const result = mapGoogleEvents([plainAllDay], ctx);

    expect(result.allDays[0].isOutOfOffice).toBeUndefined();
  });

  it("eventType==='outOfOffice' の繰り返し親イベントは EventSeries.isOutOfOffice: true になる(繰り返し不在バグ修正 2026-07-22)", () => {
    const oooSeries = baseEvent({
      id: "ooo-series",
      summary: "定期不在",
      eventType: "outOfOffice",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    });

    const result = mapGoogleEvents([oooSeries], ctx);

    expect(result.series).toHaveLength(1);
    expect(result.series[0].isOutOfOffice).toBe(true);
  });

  it("eventType が無い/'default' の繰り返し親イベントは EventSeries.isOutOfOffice: undefined のまま", () => {
    const plainSeries = baseEvent({
      id: "plain-series",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    });

    const result = mapGoogleEvents([plainSeries], ctx);

    expect(result.series[0].isOutOfOffice).toBeUndefined();
  });

  it("eventType==='outOfOffice' の例外インスタンスは InstanceOverride.patch.isOutOfOffice: true になる", () => {
    const oooException = baseEvent({
      id: "ooo-exception",
      eventType: "outOfOffice",
      recurringEventId: "ooo-series",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T18:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const result = mapGoogleEvents([oooException], ctx);

    expect(result.overrides).toHaveLength(1);
    expect(result.overrides[0].patch).toMatchObject({ isOutOfOffice: true });
  });

  it("eventType が無い例外インスタンスは patch に isOutOfOffice キー自体を持たない", () => {
    const plainException = baseEvent({
      id: "plain-exception",
      recurringEventId: "series-evt",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T14:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T15:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const result = mapGoogleEvents([plainException], ctx);

    expect(result.overrides[0].patch).not.toHaveProperty("isOutOfOffice");
  });
});

describe("mapGoogleEvents: isWorkingLocation (勤務場所の控えめ表示、2026-07-22)", () => {
  it("eventType==='workingLocation' の単発イベントは isWorkingLocation: true になる", () => {
    const wl = baseEvent({ id: "wl-single", summary: "在宅勤務", eventType: "workingLocation" });

    const result = mapGoogleEvents([wl], ctx);

    expect(result.singles[0].isWorkingLocation).toBe(true);
  });

  it("eventType が無い/'default' の単発イベントは isWorkingLocation: undefined のまま", () => {
    const noType = baseEvent({ id: "no-type-single-wl" });
    const defaultType = baseEvent({ id: "default-type-single-wl", eventType: "default" });

    const result = mapGoogleEvents([noType, defaultType], ctx);

    expect(result.singles[0].isWorkingLocation).toBeUndefined();
    expect(result.singles[1].isWorkingLocation).toBeUndefined();
  });

  it("eventType==='workingLocation' の終日イベント (start.date のみ、通常はこの形で届く) は isWorkingLocation: true になる", () => {
    const wlAllDay = baseEvent({
      id: "wl-allday",
      summary: "オフィス勤務",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
      eventType: "workingLocation",
    });

    const result = mapGoogleEvents([wlAllDay], ctx);

    expect(result.allDays).toHaveLength(1);
    expect(result.allDays[0].isWorkingLocation).toBe(true);
  });

  it("eventType が無い終日イベントは isWorkingLocation: undefined のまま", () => {
    const plainAllDay = baseEvent({
      id: "plain-allday-wl",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
    });

    const result = mapGoogleEvents([plainAllDay], ctx);

    expect(result.allDays[0].isWorkingLocation).toBeUndefined();
  });

  it("eventType==='workingLocation' の繰り返し親イベントは EventSeries.isWorkingLocation: true になる", () => {
    const wlSeries = baseEvent({
      id: "wl-series",
      summary: "定期在宅",
      eventType: "workingLocation",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    });

    const result = mapGoogleEvents([wlSeries], ctx);

    expect(result.series).toHaveLength(1);
    expect(result.series[0].isWorkingLocation).toBe(true);
  });

  it("eventType が無い/'default' の繰り返し親イベントは EventSeries.isWorkingLocation: undefined のまま", () => {
    const plainSeries = baseEvent({
      id: "plain-series-wl",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    });

    const result = mapGoogleEvents([plainSeries], ctx);

    expect(result.series[0].isWorkingLocation).toBeUndefined();
  });

  it("eventType==='workingLocation' の例外インスタンスは InstanceOverride.patch.isWorkingLocation: true になる", () => {
    const wlException = baseEvent({
      id: "wl-exception",
      eventType: "workingLocation",
      recurringEventId: "wl-series",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T18:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const result = mapGoogleEvents([wlException], ctx);

    expect(result.overrides).toHaveLength(1);
    expect(result.overrides[0].patch).toMatchObject({ isWorkingLocation: true });
  });

  it("eventType が無い例外インスタンスは patch に isWorkingLocation キー自体を持たない", () => {
    const plainException = baseEvent({
      id: "plain-exception-wl",
      recurringEventId: "series-evt",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T14:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T15:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const result = mapGoogleEvents([plainException], ctx);

    expect(result.overrides[0].patch).not.toHaveProperty("isWorkingLocation");
  });
});

describe("mapGoogleEvents: 参加ステータス表示 (RSVP、2026-07-22)", () => {
  it("単発イベントの selfResponseStatus/isOrganizer/hasConference を occurrence へ写す", () => {
    const evt = baseEvent({
      id: "rsvp-single",
      selfResponseStatus: "tentative",
      isOrganizer: true,
      hasConference: true,
    });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.singles[0].responseStatus).toBe("tentative");
    expect(result.singles[0].isOrganizer).toBe(true);
    expect(result.singles[0].hasConference).toBe(true);
  });

  it("attendees の無い単発イベント(selfResponseStatus undefined)は responseStatus も undefined のまま(従来どおり通常表示)", () => {
    const evt = baseEvent({ id: "no-rsvp-single" });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.singles[0].responseStatus).toBeUndefined();
    expect(result.singles[0].isOrganizer).toBeUndefined();
    expect(result.singles[0].hasConference).toBeUndefined();
  });

  it("isOrganizer/hasConference が false 相当 (未設定) なら occurrence にキー自体を持たせない", () => {
    const evt = baseEvent({ id: "no-organizer-single", selfResponseStatus: "declined" });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.singles[0]).not.toHaveProperty("isOrganizer");
    expect(result.singles[0]).not.toHaveProperty("hasConference");
  });

  it("終日イベント (start.date のみ) にも同じ3フィールドを写す", () => {
    const evt = baseEvent({
      id: "rsvp-allday",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
      selfResponseStatus: "accepted",
      isOrganizer: true,
      hasConference: true,
    });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.allDays[0].responseStatus).toBe("accepted");
    expect(result.allDays[0].isOrganizer).toBe(true);
    expect(result.allDays[0].hasConference).toBe(true);
  });

  it("繰り返し親イベントは EventSeries に同じ3フィールドを写す", () => {
    const evt = baseEvent({
      id: "rsvp-series",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
      selfResponseStatus: "declined",
      isOrganizer: true,
      hasConference: true,
    });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.series[0].responseStatus).toBe("declined");
    expect(result.series[0].isOrganizer).toBe(true);
    expect(result.series[0].hasConference).toBe(true);
  });

  it("例外インスタンスは InstanceOverride.patch に同じ3フィールドを写す", () => {
    const evt = baseEvent({
      id: "rsvp-exception",
      recurringEventId: "rsvp-series",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T18:00:00+09:00", timeZone: "Asia/Tokyo" },
      selfResponseStatus: "needsAction",
      isOrganizer: true,
      hasConference: true,
    });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.overrides[0].patch).toMatchObject({
      responseStatus: "needsAction",
      isOrganizer: true,
      hasConference: true,
    });
  });

  it("RSVP 情報の無い例外インスタンスは patch にキー自体を持たない(展開時にシリーズ側へフォールバックさせるため)", () => {
    const evt = baseEvent({
      id: "no-rsvp-exception",
      recurringEventId: "series-evt",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T14:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T15:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.overrides[0].patch).not.toHaveProperty("responseStatus");
    expect(result.overrides[0].patch).not.toHaveProperty("isOrganizer");
    expect(result.overrides[0].patch).not.toHaveProperty("hasConference");
  });
});

describe("mapGoogleEvents: 会議参加 URL (conferenceUrl、2026-07-25)", () => {
  const MEET_URL = "https://meet.google.com/abc-defg-hij";

  it("単発イベントの conferenceUrl を occurrence へ写す", () => {
    const evt = baseEvent({ id: "conf-single", hasConference: true, conferenceUrl: MEET_URL });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.singles[0].conferenceUrl).toBe(MEET_URL);
  });

  it("終日イベント (start.date のみ) にも conferenceUrl を写す", () => {
    const evt = baseEvent({
      id: "conf-allday",
      start: { date: "2026-07-20" },
      end: { date: "2026-07-21" },
      hasConference: true,
      conferenceUrl: MEET_URL,
    });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.allDays[0].conferenceUrl).toBe(MEET_URL);
  });

  it("繰り返し親イベントは EventSeries へ conferenceUrl を写す", () => {
    const evt = baseEvent({
      id: "conf-series",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
      hasConference: true,
      conferenceUrl: MEET_URL,
    });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.series[0].conferenceUrl).toBe(MEET_URL);
  });

  it("例外インスタンスは InstanceOverride.patch へ conferenceUrl を写す", () => {
    const evt = baseEvent({
      id: "conf-exception",
      recurringEventId: "conf-series",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T18:00:00+09:00", timeZone: "Asia/Tokyo" },
      hasConference: true,
      conferenceUrl: MEET_URL,
    });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.overrides[0].patch).toMatchObject({ conferenceUrl: MEET_URL });
  });

  it("conferenceUrl の無いイベントはキー自体を持たない (hasConference のみ true = 電話参加のみの会議)", () => {
    const evt = baseEvent({ id: "conf-url-less", hasConference: true });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.singles[0].hasConference).toBe(true);
    expect(result.singles[0]).not.toHaveProperty("conferenceUrl");
  });

  it("conferenceUrl の無い例外インスタンスは patch にキーを持たない(シリーズ側へフォールバックさせるため)", () => {
    const evt = baseEvent({
      id: "conf-url-less-exception",
      recurringEventId: "conf-series",
      originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
      start: { dateTime: "2026-07-27T14:00:00+09:00", timeZone: "Asia/Tokyo" },
      end: { dateTime: "2026-07-27T15:00:00+09:00", timeZone: "Asia/Tokyo" },
    });

    const result = mapGoogleEvents([evt], ctx);

    expect(result.overrides[0].patch).not.toHaveProperty("conferenceUrl");
  });
});

describe("mapGoogleEvents: 参加者一覧 (attendees、2026-07-30)", () => {
  const ATTENDEES = [
    { email: "boss@example.com", displayName: "主催", organizer: true as const, responseStatus: "accepted" as const },
    { email: "me@example.com", self: true as const, responseStatus: "tentative" as const },
  ];

  it("単発イベントの attendees を occurrence へ写す", () => {
    const result = mapGoogleEvents([baseEvent({ id: "att-single", attendees: ATTENDEES })], ctx);

    expect(result.singles[0].attendees).toEqual(ATTENDEES);
  });

  it("終日イベント (start.date のみ) にも attendees を写す", () => {
    const result = mapGoogleEvents(
      [
        baseEvent({
          id: "att-allday",
          start: { date: "2026-07-20" },
          end: { date: "2026-07-21" },
          attendees: ATTENDEES,
        }),
      ],
      ctx,
    );

    expect(result.allDays[0].attendees).toEqual(ATTENDEES);
  });

  it("繰り返し親イベントは EventSeries へ attendees を写す", () => {
    const result = mapGoogleEvents(
      [baseEvent({ id: "att-series", recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"], attendees: ATTENDEES })],
      ctx,
    );

    expect(result.series[0].attendees).toEqual(ATTENDEES);
  });

  it("例外インスタンスは InstanceOverride.patch へ attendees を写す", () => {
    const result = mapGoogleEvents(
      [
        baseEvent({
          id: "att-exception",
          recurringEventId: "att-series",
          originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
          start: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
          end: { dateTime: "2026-07-27T11:00:00+09:00", timeZone: "Asia/Tokyo" },
          attendees: ATTENDEES,
        }),
      ],
      ctx,
    );

    expect(result.overrides[0].patch?.attendees).toEqual(ATTENDEES);
  });

  it("attendeesOmitted も attendees と対で写す", () => {
    const result = mapGoogleEvents(
      [baseEvent({ id: "att-omitted", attendees: ATTENDEES, attendeesOmitted: true })],
      ctx,
    );

    expect(result.singles[0].attendeesOmitted).toBe(true);
  });

  it("attendees が無い/空なら occurrence 側もキー自体を持たない", () => {
    const result = mapGoogleEvents(
      [baseEvent({ id: "att-none" }), baseEvent({ id: "att-empty", attendees: [] })],
      ctx,
    );

    expect(result.singles[0]).not.toHaveProperty("attendees");
    expect(result.singles[1]).not.toHaveProperty("attendees");
  });
});

describe("mapGoogleEvents: 予定ごとのリマインダー (reminders、2026-07-31)", () => {
  it("単発イベントの reminders を occurrence へ写す", () => {
    const result = mapGoogleEvents(
      [baseEvent({ id: "rem-single", reminders: { minutes: [10, 60] } })],
      ctx,
    );

    expect(result.singles[0].reminders).toEqual({ minutes: [10, 60] });
  });

  it("useDefault もそのまま写す (分数はカレンダー既定側から解決する)", () => {
    const result = mapGoogleEvents(
      [baseEvent({ id: "rem-default", reminders: { useDefault: true } })],
      ctx,
    );

    expect(result.singles[0].reminders).toEqual({ useDefault: true });
  });

  it("空の minutes (= リマインダーなし) も落とさずに写す ―― 未同期と区別が付かなくなるため", () => {
    const result = mapGoogleEvents([baseEvent({ id: "rem-empty", reminders: { minutes: [] } })], ctx);

    expect(result.singles[0].reminders).toEqual({ minutes: [] });
  });

  it("繰り返し親イベントは EventSeries へ写す", () => {
    const result = mapGoogleEvents(
      [
        baseEvent({
          id: "rem-series",
          recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
          reminders: { minutes: [30] },
        }),
      ],
      ctx,
    );

    expect(result.series[0].reminders).toEqual({ minutes: [30] });
  });

  it("例外インスタンスは InstanceOverride.patch へ写す (その回だけ通知を切れる)", () => {
    const result = mapGoogleEvents(
      [
        baseEvent({
          id: "rem-exception",
          recurringEventId: "rem-series",
          originalStartTime: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
          start: { dateTime: "2026-07-27T10:00:00+09:00", timeZone: "Asia/Tokyo" },
          end: { dateTime: "2026-07-27T11:00:00+09:00", timeZone: "Asia/Tokyo" },
          reminders: { minutes: [] },
        }),
      ],
      ctx,
    );

    expect(result.overrides[0].patch?.reminders).toEqual({ minutes: [] });
  });

  it("終日イベントには写さない ―― 終日は通知の対象外で、読む側がいないため", () => {
    const result = mapGoogleEvents(
      [
        baseEvent({
          id: "rem-allday",
          start: { date: "2026-07-20" },
          end: { date: "2026-07-21" },
          reminders: { minutes: [1440] },
        }),
      ],
      ctx,
    );

    expect(result.allDays[0]).not.toHaveProperty("reminders");
  });

  it("reminders が無ければ occurrence 側もキー自体を持たない", () => {
    const result = mapGoogleEvents([baseEvent({ id: "rem-none" })], ctx);

    expect(result.singles[0]).not.toHaveProperty("reminders");
  });
});

describe("mapGoogleEvents: 予定あり/予定なし (transparency、2026-12-06)", () => {
  it("transparent の単発/終日は transparency を載せ、opaque/未設定は載せない", () => {
    const result = mapGoogleEvents(
      [
        baseEvent({ id: "free", transparency: "transparent" }),
        baseEvent({ id: "busy", transparency: "opaque" }),
        baseEvent({ id: "unset" }),
        baseEvent({
          id: "free-allday",
          start: { date: "2026-07-20" },
          end: { date: "2026-07-21" },
          transparency: "transparent",
        }),
      ],
      ctx,
    );

    const byId = (id: string) => result.singles.find((s) => s.id === `g:acc-1:cal-1:${id}`);
    expect(byId("free")?.transparency).toBe("transparent");
    expect(byId("busy")).not.toHaveProperty("transparency");
    expect(byId("unset")).not.toHaveProperty("transparency");
    expect(result.allDays[0].transparency).toBe("transparent");
  });

  it("繰り返しの親は EventSeries へ写す", () => {
    const result = mapGoogleEvents(
      [
        baseEvent({
          id: "series",
          recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
          transparency: "transparent",
        }),
      ],
      ctx,
    );
    expect(result.series[0].transparency).toBe("transparent");
  });

  it("例外インスタンスは予定ありも明示する (シリーズ側の予定なしへ化けないように)", () => {
    const originalStart = "2026-07-20T10:00:00+09:00";
    const instance = (transparency?: "opaque" | "transparent"): GoogleEventDTO =>
      baseEvent({
        id: "series_20260720T010000Z",
        recurringEventId: "series",
        originalStartTime: { dateTime: originalStart, timeZone: "Asia/Tokyo" },
        ...(transparency ? { transparency } : {}),
      });
    expect(mapGoogleEvents([instance()], ctx).overrides[0].patch?.transparency).toBe("opaque");
    expect(mapGoogleEvents([instance("transparent")], ctx).overrides[0].patch?.transparency).toBe(
      "transparent",
    );
  });
});
