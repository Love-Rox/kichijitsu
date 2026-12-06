import { describe, expect, it } from "vite-plus/test";
import { Temporal } from "@js-temporal/polyfill";
import type { EventSeries, InstanceOverride } from "../model/series";
import type { AllDayOccurrence, Occurrence } from "../model/types";
import { overrideRefForEdit, planEditApply } from "./editApply";
import type { EventEditDraft } from "./eventEdit";

const TZ = "Asia/Tokyo";

function zms(iso: string): number {
  return Temporal.PlainDateTime.from(iso).toZonedDateTime(TZ).epochMilliseconds;
}

const SERIES_ID = "g:acc-1:cal-1:series-1";
const ORIGINAL_START = zms("2026-07-20T10:00");

function series(overrides: Partial<EventSeries> = {}): EventSeries {
  return {
    id: SERIES_ID,
    title: "定例",
    color: "#3b82f6",
    source: "google",
    accountId: "acc-1",
    calendarId: "cal-1",
    dtstartIso: "2026-06-15T10:00",
    timeZone: TZ,
    durationMin: 30,
    rrule: "FREQ=WEEKLY;BYDAY=MO,WE",
    exdatesMs: [],
    ...overrides,
  };
}

function single(overrides: Partial<Occurrence> = {}): Occurrence {
  return {
    id: "g:acc-1:cal-1:evt-1",
    seriesId: null,
    title: "単発",
    startMs: zms("2026-07-20T10:00"),
    endMs: zms("2026-07-20T11:00"),
    color: "#3b82f6",
    source: "google",
    accountId: "acc-1",
    calendarId: "cal-1",
    ...overrides,
  };
}

function instance(overrides: Partial<Occurrence> = {}): Occurrence {
  return single({
    id: `${SERIES_ID}:${ORIGINAL_START}`,
    seriesId: SERIES_ID,
    originalStartMs: ORIGINAL_START,
    title: "定例",
    startMs: ORIGINAL_START,
    endMs: zms("2026-07-20T10:30"),
    ...overrides,
  });
}

function allDay(overrides: Partial<AllDayOccurrence> = {}): AllDayOccurrence {
  return {
    id: "g:acc-1:cal-1:evt-2",
    seriesId: null,
    title: "終日",
    startDate: "2026-07-20",
    endDate: "2026-07-20",
    color: "#3b82f6",
    source: "google",
    accountId: "acc-1",
    calendarId: "cal-1",
    ...overrides,
  };
}

function draftOf(original: Occurrence, overrides: Partial<EventEditDraft> = {}): EventEditDraft {
  return {
    title: original.title,
    location: original.location ?? "",
    description: original.description ?? "",
    isAllDay: false,
    startMs: original.startMs,
    endMs: original.endMs,
    ...overrides,
  };
}

describe("planEditApply — すべての予定 (series)", () => {
  it("series のタイトル・場所・説明を書き換える", () => {
    const original = instance();
    const plan = planEditApply({
      original,
      draft: draftOf(original, { title: "新", location: "会議室", description: "議題" }),
      timeZone: TZ,
      scope: "all",
      series: series(),
      existingOverride: null,
    });
    expect(plan.kind).toBe("series");
    if (plan.kind !== "series") return;
    expect(plan.series).toMatchObject({
      id: SERIES_ID,
      title: "新",
      location: "会議室",
      description: "議題",
    });
  });

  it("予定あり/なしは変えたときだけ series へ反映する", () => {
    const original = instance();
    const untouched = planEditApply({
      original,
      draft: draftOf(original, { title: "新" }),
      timeZone: TZ,
      scope: "all",
      series: series({ transparency: "transparent" }),
      existingOverride: null,
    });
    // 触っていない (original も draft も既定の「予定あり」) ので、series 側の値を上書きしない
    expect(untouched.kind === "series" && untouched.series.transparency).toBe("transparent");

    const changed = planEditApply({
      original,
      draft: draftOf(original, { transparency: "transparent" }),
      timeZone: TZ,
      scope: "all",
      series: series(),
      existingOverride: null,
    });
    expect(changed.kind === "series" && changed.series.transparency).toBe("transparent");
  });

  it("scope が all でも series が無ければ、単発・この回の経路になる", () => {
    const original = single();
    const plan = planEditApply({
      original,
      draft: draftOf(original, { title: "新" }),
      timeZone: TZ,
      scope: "all",
      series: null,
      existingOverride: null,
    });
    expect(plan.kind).toBe("timed");
  });
});

describe("planEditApply — シリーズの1回分 (override)", () => {
  it("override に編集内容を新規で作る(場所・説明の空文字は undefined、予定ありを明示)", () => {
    const original = instance();
    const plan = planEditApply({
      original,
      draft: draftOf(original, {
        title: "この回だけ",
        startMs: zms("2026-07-20T11:00"),
        endMs: zms("2026-07-20T11:30"),
      }),
      timeZone: TZ,
      scope: "this",
      series: series(),
      existingOverride: null,
    });
    expect(plan.kind).toBe("timed");
    if (plan.kind !== "timed") return;
    expect(plan.removeAllDayId).toBeNull();
    expect(plan.next).toMatchObject({ id: original.id, title: "この回だけ" });
    expect(plan.override).toEqual({
      id: original.id,
      seriesId: SERIES_ID,
      originalStartMs: ORIGINAL_START,
      patch: {
        title: "この回だけ",
        startMs: zms("2026-07-20T11:00"),
        endMs: zms("2026-07-20T11:30"),
        location: undefined,
        description: undefined,
        transparency: "opaque",
      },
    });
  });

  it("既存 override の patch(Meet・参加ステータスなど)を保ってマージする", () => {
    const original = instance();
    const existing: InstanceOverride = {
      id: original.id,
      seriesId: SERIES_ID,
      originalStartMs: ORIGINAL_START,
      patch: { conferenceUrl: "https://meet.example/x", hasConference: true, title: "旧" },
    };
    const plan = planEditApply({
      original,
      draft: draftOf(original, { title: "新", transparency: "transparent" }),
      timeZone: TZ,
      scope: "this",
      series: series(),
      existingOverride: existing,
    });
    expect(plan.kind === "timed" && plan.override?.patch).toMatchObject({
      conferenceUrl: "https://meet.example/x",
      hasConference: true,
      title: "新",
      transparency: "transparent",
    });
  });
});

describe("planEditApply — 単発と終日⇔時刻の変換", () => {
  it("単発の時刻予定は override を持たない", () => {
    const original = single();
    const plan = planEditApply({
      original,
      draft: draftOf(original, { title: "新" }),
      timeZone: TZ,
      scope: "this",
      series: null,
      existingOverride: null,
    });
    expect(plan).toMatchObject({
      kind: "timed",
      removeAllDayId: null,
      override: null,
      next: { id: original.id, title: "新" },
    });
  });

  it("時刻予定 → 終日予定: 時刻予定の id を取り除く対象にする", () => {
    const original = single();
    const plan = planEditApply({
      original,
      draft: draftOf(original, {
        isAllDay: true,
        startMs: zms("2026-07-20T00:00"),
        endMs: zms("2026-07-21T00:00"),
      }),
      timeZone: TZ,
      scope: "this",
      series: null,
      existingOverride: null,
    });
    expect(plan).toMatchObject({
      kind: "allDay",
      removeTimedId: original.id,
      next: { id: original.id, startDate: "2026-07-20", endDate: "2026-07-20", seriesId: null },
    });
  });

  it("終日予定のまま終日で保存: 取り除く対象は無い", () => {
    const original = allDay();
    const plan = planEditApply({
      original,
      draft: {
        title: "新",
        location: "",
        description: "",
        isAllDay: true,
        startMs: zms("2026-07-20T00:00"),
        endMs: zms("2026-07-22T00:00"),
      },
      timeZone: TZ,
      scope: "this",
      series: null,
      existingOverride: null,
    });
    expect(plan).toMatchObject({
      kind: "allDay",
      removeTimedId: null,
      next: { title: "新", startDate: "2026-07-20", endDate: "2026-07-21" },
    });
  });

  it("終日予定 → 時刻予定: 終日予定の id を取り除く対象にし、override は持たない", () => {
    const original = allDay();
    const plan = planEditApply({
      original,
      draft: {
        title: "終日",
        location: "",
        description: "",
        isAllDay: false,
        startMs: zms("2026-07-20T09:00"),
        endMs: zms("2026-07-20T10:00"),
      },
      timeZone: TZ,
      scope: "this",
      series: null,
      existingOverride: null,
    });
    expect(plan).toMatchObject({
      kind: "timed",
      removeAllDayId: original.id,
      override: null,
      next: { id: original.id, startMs: zms("2026-07-20T09:00") },
    });
    expect(plan.kind === "timed" && "startDate" in plan.next).toBe(false);
  });
});

describe("overrideRefForEdit", () => {
  it("時刻のままのシリーズの1回分だけ宛先を返す", () => {
    const original = instance();
    expect(
      overrideRefForEdit({ original, draft: draftOf(original), scope: "this", series: series() }),
    ).toEqual({ id: original.id, seriesId: SERIES_ID, originalStartMs: ORIGINAL_START });
  });

  it("すべての予定・終日化・単発では要らない", () => {
    const original = instance();
    expect(
      overrideRefForEdit({ original, draft: draftOf(original), scope: "all", series: series() }),
    ).toBeUndefined();
    expect(
      overrideRefForEdit({
        original,
        draft: draftOf(original, { isAllDay: true }),
        scope: "this",
        series: series(),
      }),
    ).toBeUndefined();
    const s = single();
    expect(
      overrideRefForEdit({ original: s, draft: draftOf(s), scope: "this", series: null }),
    ).toBeUndefined();
  });
});
