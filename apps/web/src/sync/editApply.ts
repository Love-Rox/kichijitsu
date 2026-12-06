/**
 * 編集保存(Google への書き戻しが成功したあと)の「手元への反映」の計画を立てる純関数。
 *
 * Web の useSaveEdit と mobile の saveEdit は、保存後の手元の反映(すべて = series を更新 /
 * この回 = override にマージ / 単発 = store 更新、終日⇔時刻の変換)を別々に書いていて、
 * 変更のたびに両方へ入れる必要があり、片方の入れ忘れが起きやすかった(2026-12-06 に共通化)。
 * ここは「何をどう書き換えるか」だけを決め、IndexedDB / SQLite / store への書き込みは
 * 呼び出し側(Web は idb、mobile は SQLite)が計画どおりに行う。
 */
import type { EventSeries, InstanceOverride } from "../model/series";
import type { AllDayOccurrence, Occurrence } from "../model/types";
import {
  applyDraftToAllDayOccurrence,
  applyDraftToOccurrence,
  subjectTimeRange,
  type EventEditDraft,
} from "./eventEdit";
import { mergeOverridePatch, resolveOverrideRef, type OverrideRef } from "./overridePatch";
import { applyScopeAllToSeries, type RecurrenceScope } from "./recurrenceScope";

export type EditApplyPlan =
  /** 「すべての予定」: series レコードを書き換えて再展開する */
  | { kind: "series"; series: EventSeries }
  /** 終日予定にする(時刻予定だったなら removeTimedId の時刻予定を取り除く) */
  | { kind: "allDay"; next: AllDayOccurrence; removeTimedId: string | null }
  /**
   * 時刻予定にする(終日予定だったなら removeAllDayId の終日予定を取り除く)。
   * シリーズ由来の1回分は override にも編集内容を持つ(無いと再展開で巻き戻る)。単発は null
   */
  | {
      kind: "timed";
      next: Occurrence;
      removeAllDayId: string | null;
      override: InstanceOverride | null;
    };

const isTimedSubject = (s: Occurrence | AllDayOccurrence): s is Occurrence => "startMs" in s;

/** 「すべての予定」を series に反映する分岐か */
function isSeriesScope(scope: RecurrenceScope, series: EventSeries | null): boolean {
  return scope === "all" && series !== null;
}

/**
 * 計画に既存の override が要るか(= 時刻予定のままのシリーズの1回分)。要るときだけ
 * 宛先を返す。呼び出し側はその id の override を読んで planEditApply の existingOverride に渡す
 * (要らない編集では読み出しを増やさない)。
 */
export function overrideRefForEdit({
  original,
  draft,
  scope,
  series,
}: {
  original: Occurrence | AllDayOccurrence;
  draft: EventEditDraft;
  scope: RecurrenceScope;
  series: EventSeries | null;
}): OverrideRef | undefined {
  if (isSeriesScope(scope, series) || draft.isAllDay || !isTimedSubject(original)) return undefined;
  return resolveOverrideRef(original);
}

export function planEditApply({
  original,
  draft,
  timeZone,
  scope,
  series,
  existingOverride,
}: {
  original: Occurrence | AllDayOccurrence;
  draft: EventEditDraft;
  timeZone: string;
  scope: RecurrenceScope;
  /** 元がシリーズの1回分のときの親 series(無ければ null) */
  series: EventSeries | null;
  /** overrideRefForEdit が返した宛先の既存 override(無ければ null) */
  existingOverride: InstanceOverride | null;
}): EditApplyPlan {
  if (series && scope === "all") {
    return {
      kind: "series",
      series: applyScopeAllToSeries({
        series,
        previous: subjectTimeRange(original, timeZone),
        next: { startMs: draft.startMs, endMs: draft.endMs },
        fields: {
          title: draft.title,
          location: draft.location,
          description: draft.description,
          // 変えたときだけ反映する (触っていない予定で、シリーズ側の値を上書きしない)
          ...((draft.transparency ?? "opaque") !== (original.transparency ?? "opaque")
            ? { transparency: draft.transparency ?? "opaque" }
            : {}),
        },
      }),
    };
  }

  const wasAllDay = !isTimedSubject(original);

  if (draft.isAllDay) {
    return {
      kind: "allDay",
      next: applyDraftToAllDayOccurrence(original, draft, timeZone),
      removeTimedId: wasAllDay ? null : original.id,
    };
  }

  const ref = wasAllDay ? undefined : resolveOverrideRef(original);
  return {
    kind: "timed",
    next: applyDraftToOccurrence(original, draft),
    removeAllDayId: wasAllDay ? original.id : null,
    override: ref
      ? mergeOverridePatch({
          ref,
          existing: existingOverride,
          fields: {
            title: draft.title,
            startMs: draft.startMs,
            endMs: draft.endMs,
            location: draft.location || undefined,
            description: draft.description || undefined,
            // 例外インスタンスは「予定あり」も明示する (InstanceOverride.patch.transparency 参照)
            transparency: draft.transparency ?? "opaque",
          },
        })
      : null,
  };
}
