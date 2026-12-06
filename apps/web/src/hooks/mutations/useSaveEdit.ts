/**
 * **編集フォームの保存と、その途中で挟む「適用範囲/ゲストへの通知」の問いかけ**を担当する
 * (useEventMutations から分割、2026-07-31)。
 *
 * 問いかけを同じファイルに置いてあるのは、これが saveEdit の中の1ステップだから ――
 * ダイアログの決定/キャンセルは saveEdit が await している Promise の resolve に流れるだけで、
 * 外から見ると「保存の途中で止まっている」状態にすぎない。
 *
 * 流儀は他の変更系と違って**「保存ボタン方式」**(ユーザー決定): 楽観的更新はせず、
 * POST /api/event/patch が成功して初めて store/IndexedDB へ反映する。したがって
 * ロールバック経路が無く、失敗は throw して EventEditForm 側のエラー表示に委ねる。
 */
import { useCallback, useRef, useState } from "react";
import type { IDBPDatabase } from "idb";
import {
  deleteAllDayOccurrencesByIds,
  deleteOccurrencesByIds,
  getOverride,
  getSeries,
  putAllDayOccurrences,
  putOccurrence,
  putOverride,
  putSeries,
  type KichijitsuDB,
} from "../../db/database";
import { reexpandCurrentWindow } from "../../expansion/ensureExpanded";
import type { AllDayOccurrence, Occurrence } from "../../model/types";
import type { AllDayStore } from "../../store/allDayStore";
import type { OccurrenceStore } from "../../store/occurrenceStore";
import { overrideRefForEdit, planEditApply } from "../../sync/editApply";
import {
  buildEventEditPatchRequest,
  isTransparencyOnlyEdit,
  subjectTimeRange,
  type EventEditDraft,
} from "../../sync/eventEdit";
import { shouldAskGuestNotify, type GuestNotify } from "../../sync/guestNotify";
import { sendJson, type CheckedFetch } from "../../sync/httpJson";
import {
  availableRecurrenceScopes,
  DEFAULT_RECURRENCE_SCOPE,
  EditScopeCancelledError,
  isSeriesInstance,
  type RecurrenceScope,
} from "../../sync/recurrenceScope";

/** 適用範囲ダイアログの表示状態 (null なら問いかけていない = 従来どおり素通り) */
export interface EditScopeConfirmState {
  title: string;
  scopes: readonly RecurrenceScope[];
  askNotify: boolean;
}

export function useSaveEdit({
  db,
  store,
  allDayStore,
  checkedFetch,
  timeZone,
}: {
  db: IDBPDatabase<KichijitsuDB> | null;
  store: OccurrenceStore;
  allDayStore: AllDayStore;
  checkedFetch: CheckedFetch;
  timeZone: string;
}): {
  saveEdit: (original: Occurrence | AllDayOccurrence, draft: EventEditDraft) => Promise<void>;
  editScopeConfirm: EditScopeConfirmState | null;
  confirmEditScope: (scope: RecurrenceScope, notify: GuestNotify) => void;
  cancelEditScope: () => void;
} {
  /**
   * 編集フォーム保存時の適用範囲の問いかけ (2026-07-30)。saveEdit が繰り返し予定を
   * 相手にしたときだけ立ち、ダイアログの決定/キャンセルで resolve する Promise を
   * ref に預けておく ―― saveEdit は「保存ボタン方式」で await できるので、
   * EventEditForm 側に新しい配線を足さずに問いかけを挟める。
   */
  const [editScopeConfirm, setEditScopeConfirm] = useState<EditScopeConfirmState | null>(null);
  const editScopeResolveRef = useRef<
    ((choice: { scope: RecurrenceScope; notify: GuestNotify } | null) => void) | undefined
  >(undefined);

  // ---- 編集フォーム保存時の適用範囲の問いかけ (2026-07-30) ----
  // ダイアログの決定/キャンセルを、saveEdit が await している Promise の resolve に流す。
  const confirmEditScope = useCallback((scope: RecurrenceScope, notify: GuestNotify) => {
    editScopeResolveRef.current?.({ scope, notify });
  }, []);
  const cancelEditScope = useCallback(() => {
    editScopeResolveRef.current?.(null);
  }, []);

  // ---- 予定の編集フォーム (フェーズ2、2026-07-22) ----
  // 「保存ボタン方式」(ユーザー決定): ドラッグ確定 (persist) と違い楽観的更新は行わない
  // ―― POST /api/event/patch が成功して初めて store/IndexedDB へ反映する。そのため失敗時の
  // ロールバックは不要で、EventEditForm 側がエラー表示してフォームを開いたまま再試行できる
  // ようにするだけで良い(このハンドラは reject をそのまま投げ返すだけ)。
  //
  // 終日⇔時刻の変換 (isAllDay トグル): 元が Occurrence で draft.isAllDay===true、または
  // 元が AllDayOccurrence で draft.isAllDay===false のとき、occurrenceStore⇔allDayStore
  // (および IndexedDB の occurrences⇔allDayOccurrences ストア)の間で置き換える
  // (id は Google の実 event id に対応する不変のキーなので、ストアを跨いでも同じ id を使う)。
  const saveEdit = useCallback(
    async (original: Occurrence | AllDayOccurrence, draft: EventEditDraft): Promise<void> => {
      if (!db) throw new Error("database not ready");

      // ---- 適用範囲 (2026-07-30) とゲストへの通知 (2026-07-31) の問いかけ ----
      // **繰り返しでなく、ゲストもいない予定では両方とも空/false** になり、ここは丸ごと
      // 素通りする (問いかけも series の読み出しも増えない = 従来と全く同じ経路)。
      const previousRange = subjectTimeRange(original, timeZone);
      const nextRange = { startMs: draft.startMs, endMs: draft.endMs };
      const series = isSeriesInstance(original)
        ? ((await getSeries(db, original.seriesId!)) ?? null)
        : null;
      const scopes = availableRecurrenceScopes({
        subject: original,
        series,
        previous: previousRange,
        next: nextRange,
      });
      // 繰り返しでない普通の予定でも、ゲストがいて自分が主催なら問いかける
      // (Google カレンダー自身が更新時にそうしている、sync/guestNotify.ts 参照)
      // 予定あり/予定なしだけの変更は、ゲストに知らせる内容ではないので訊かない (サーバーが内部で none にする)
      const askNotify =
        shouldAskGuestNotify(original) && !isTransparencyOnlyEdit(original, draft, timeZone);
      let scope: RecurrenceScope = DEFAULT_RECURRENCE_SCOPE;
      let notify: GuestNotify | undefined;
      if (scopes.length > 0 || askNotify) {
        // 選択肢が「この予定のみ」1つきりでも問いかけは出す ―― 繰り返し予定を編集して
        // いるのに、それが1回分だけに効くことを黙っているのが元々の問題だったため。
        const chosen = await new Promise<{ scope: RecurrenceScope; notify: GuestNotify } | null>(
          (resolve) => {
            editScopeResolveRef.current = resolve;
            setEditScopeConfirm({ title: draft.title || original.title, scopes, askNotify });
          },
        );
        editScopeResolveRef.current = undefined;
        setEditScopeConfirm(null);
        if (chosen === null) throw new EditScopeCancelledError();
        scope = chosen.scope;
        notify = chosen.notify;
      }

      const patchReq = buildEventEditPatchRequest(original, draft, timeZone, scope, series, notify);
      if (!patchReq) {
        throw new Error("kichijitsu: could not build edit EventPatchRequest");
      }
      // httpJson の postJson ではなく sendJson + 自前 throw にしてあるのは、
      // このメッセージ(kichijitsu: 接頭辞 + "(edit)")を変えないため
      const res = await sendJson(checkedFetch, "POST", "/api/event/patch", patchReq);
      if (!res.ok) {
        throw new Error(`kichijitsu: POST /api/event/patch (edit) failed: ${res.status}`);
      }

      // ---- 手元への反映 (計画は sync/editApply.ts の純関数。mobile の saveEdit と共通) ----
      // ここまで来ている = Google への書き戻しは成功済みなので、ロールバック経路は要らない
      // (編集フォームは「保存ボタン方式」)。
      // - 「すべての予定」(2026-07-30): 反映先は override ではなく series レコードそのもの。
      //   書き換えて再展開すれば、展開済み occurrence 全体に変更が行き渡る (persist の scope==='all' と同じ)。
      // - シリーズ由来の1回分: override にも編集内容を書く(これが無いと再展開のたびに
      //   タイトル/場所/説明がシリーズ側の値に巻き戻る)。既存 patch はマージする。
      const overrideRef = overrideRefForEdit({ original, draft, scope, series });
      const plan = planEditApply({
        original,
        draft,
        timeZone,
        scope,
        series,
        existingOverride: overrideRef ? ((await getOverride(db, overrideRef.id)) ?? null) : null,
      });

      if (plan.kind === "series") {
        await putSeries(db, plan.series);
        await reexpandCurrentWindow(db, store);
        return;
      }

      if (plan.kind === "allDay") {
        if (plan.removeTimedId !== null) {
          // 時刻予定 → 終日予定: occurrenceStore/IndexedDB から取り除く
          store.remove([plan.removeTimedId]);
          await deleteOccurrencesByIds(db, [plan.removeTimedId]);
        }
        allDayStore.update(plan.next);
        await putAllDayOccurrences(db, [plan.next]);
        return;
      }

      if (plan.removeAllDayId !== null) {
        // 終日予定 → 時刻予定: allDayStore/IndexedDB から取り除く
        allDayStore.remove([plan.removeAllDayId]);
        await deleteAllDayOccurrencesByIds(db, [plan.removeAllDayId]);
      }
      if (plan.override) await putOverride(db, plan.override);
      store.update(plan.next);
      await putOccurrence(db, plan.next);
    },
    [db, store, allDayStore, checkedFetch, timeZone],
  );

  return { saveEdit, editScopeConfirm, confirmEditScope, cancelEditScope };
}
