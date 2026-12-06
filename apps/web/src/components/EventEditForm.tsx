import { useId, useMemo, useState } from "react";
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { filterLocationSuggestions } from "../layout/locationSuggestions";
import { useLocationCandidates } from "../hooks/useLocationSuggestions";
import {
  dateValueToExclusiveEndMs,
  dateValueToMs,
  datetimeLocalValueToMs,
  msExclusiveToDateValue,
  msToDateValue,
  msToDatetimeLocalValue,
  validateEventEditDraft,
  type EventEditDraft,
} from "../sync/eventEdit";
import { EditScopeCancelledError } from "../sync/recurrenceScope";
import { DEFAULT_AUTO_DECLINE } from "../sync/eventCreate";
import { EventKindFields, type EventKindValue } from "./EventKindFields";

/**
 * 書き込み先カレンダーの選択 (2026-07-29 全項目入力)。作成モードでのみ渡す ―― 既存予定の
 * 編集で「別カレンダーへ移す」のは Google 上は move API が要る別操作なので、編集モードでは
 * 意図的に出さない (渡さなければ従来どおり何も描画されない)。
 */
export interface EventEditCalendarChoice {
  /**
   * 選択肢。key は `${accountId}:${calendarId}` (sync/eventCreate.ts の writeTargetKey)。
   * 色の丸は付けない ―― <option> の中身はブラウザ/OS 側の描画で任意の DOM を置けないため、
   * カレンダー名だけで識別する。
   */
  options: readonly { key: string; label: string }[];
  value: string;
  onChange: (key: string) => void;
}

export interface EventEditFormProps {
  initialDraft: EventEditDraft;
  timeZone: string;
  /**
   * 作成モードか (2026-07-29 全項目入力)。**省略時は従来どおりの編集モード**で、
   * ラベル・エラー文言・描画される項目のいずれも変わらない。作成モードでは
   * ボタンとエラー文言が「作成」系になり、calendarChoice を渡せば書き込み先の選択も出る。
   */
  mode?: "edit" | "create";
  calendarChoice?: EventEditCalendarChoice;
  /**
   * 終日トグルを出すか。繰り返し予定 (シリーズ由来、seriesId !== null) の1回分は
   * InstanceOverride が isAllDay の概念を持たない (v1 の終日繰り返し自体が未対応) ため、
   * 呼び出し側 (EventBlock/AllDayBar) が occurrence.seriesId === null のときだけ true を渡す。
   */
  canToggleAllDay: boolean;
  /** 保存ボタン。成功で resolve、失敗で reject(このコンポーネントがエラー表示してフォームを開いたままにする) */
  onSave: (draft: EventEditDraft) => Promise<void>;
  onCancel: () => void;
}

/**
 * 予定編集フォーム(フェーズ2、2026-07-22)。詳細ポップオーバー (EventBlock.tsx の
 * EventDetailCard) の編集モードとして描画される。時刻は datetime-local / 終日は date
 * 入力による精密入力(ドラッグ操作は使わない、要件どおり)。保存は非同期
 * (App.tsx の handleEditSave が POST /api/event/patch を待ってからローカルへ反映する
 * 「保存ボタン方式」)なので、このコンポーネント自身は楽観的更新を行わず、
 * 保存中・失敗を自前の state で表示する。
 *
 * 2026-07-29「全項目入力」で、**新規作成でも同じフォームを使う**ようにした
 * (DayColumn の作成ドラフト → 「詳細」)。作成側は onSave が楽観的作成を起動して即
 * resolve する(= 実質同期的に閉じる)ので、上の「保存ボタン方式」の説明は編集モードの話。
 * mode / calendarChoice を省略すれば描画も挙動も従来の編集モードのまま。
 */
export function EventEditForm({
  initialDraft,
  timeZone,
  mode = "edit",
  calendarChoice,
  canToggleAllDay,
  onSave,
  onCancel,
}: EventEditFormProps) {
  const [draft, setDraft] = useState<EventEditDraft>(initialDraft);
  const [submitting, setSubmitting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const isCreate = mode === "create";
  const validationError = validateEventEditDraft(draft);

  /*
   * 場所の入力補完 (2026-07-29)。候補は過去の予定の location から作る
   * (layout/locationSuggestions.ts、外部の場所検索は使わない)。
   *
   * 数えるのは**このフォームを開いた1回だけ**: getCandidates は context 越しに来る安定した
   * 関数なので、useMemo の依存はマウント中ずっと変わらない。入力のたびに走るのは
   * filterLocationSuggestions(候補プールの絞り込み、高々200件の走査)だけ。
   *
   * 見せ方は ManualWorkLogForm の org/repo 手入力フォールバックと同じ <datalist> ―― 候補の
   * 表示・キーボード選択・IME との同居をすべてブラウザに任せられ、新しい意匠も増えない。
   */
  const getLocationCandidates = useLocationCandidates();
  const locationCandidates = useMemo(
    () => getLocationCandidates?.() ?? [],
    [getLocationCandidates],
  );
  const locationSuggestions = useMemo(
    () => filterLocationSuggestions(locationCandidates, draft.location),
    [locationCandidates, draft.location],
  );
  // useId の生成値には id 属性で扱いにくい記号が含まれるため英数字だけに落とす。
  // フォームが同時に複数開いても datalist の id がぶつからないようにするのが目的
  const locationListId = `event-edit-location-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;

  function handleToggleAllDay(nextIsAllDay: boolean) {
    setDraft((prev) => {
      if (nextIsAllDay === prev.isAllDay) return prev;
      if (nextIsAllDay) {
        // 時刻 → 終日: 開始時刻の属する日を開始日、同じ日を終了日(単日)にする
        const dateValue = msToDateValue(prev.startMs, timeZone);
        return {
          ...prev,
          isAllDay: true,
          startMs: dateValueToMs(dateValue, timeZone),
          endMs: dateValueToExclusiveEndMs(dateValue, timeZone),
        };
      }
      // 終日 → 時刻: 開始日の 9:00〜10:00 をデフォルトにする(自然な初期値、ユーザーがすぐ調整できる)
      const dateValue = msToDateValue(prev.startMs, timeZone);
      const startMs = datetimeLocalValueToMs(`${dateValue}T09:00`, timeZone);
      return { ...prev, isAllDay: false, startMs, endMs: startMs + 60 * 60_000 };
    });
  }

  const isOoo = isCreate && draft.eventType === "outOfOffice";
  const kindValue: EventKindValue = {
    kind: isOoo ? "outOfOffice" : "default",
    autoDecline: draft.autoDecline ?? DEFAULT_AUTO_DECLINE,
    declineMessage: draft.declineMessage ?? "",
  };

  function handleKindChange(next: EventKindValue) {
    // 不在は終日にできない: 切り替えたら時刻予定へ戻す(終日 → 時刻の既定 9:00–10:00)
    if (next.kind === "outOfOffice" && draft.isAllDay) handleToggleAllDay(false);
    setDraft((prev) => ({
      ...prev,
      eventType: next.kind,
      autoDecline: next.autoDecline,
      declineMessage: next.declineMessage,
    }));
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (validationError || submitting) return;
    setSubmitting(true);
    setSaveError(null);
    onSave(draft)
      .catch((err) => {
        // 適用範囲の問いかけ (繰り返し予定、2026-07-30) をキャンセルしたときは、
        // 失敗ではないのでエラー文言を出さずフォームを開いたままにする
        // ―― 「保存できませんでした」と出すと、自分でキャンセルしたのに失敗したように見える
        if (err instanceof EditScopeCancelledError) return;
        console.error("kichijitsu: event edit save failed", err);
        setSaveError(
          isCreate
            ? "作成できませんでした。もう一度お試しください"
            : "保存できませんでした。もう一度お試しください",
        );
      })
      .finally(() => setSubmitting(false));
  }

  function handleKeyDown(e: ReactKeyboardEvent<HTMLFormElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  }

  return (
    <form className="event-edit-form" onSubmit={handleSubmit} onKeyDown={handleKeyDown}>
      {isCreate && <EventKindFields value={kindValue} onChange={handleKindChange} />}
      <label className="event-edit-field">
        <span className="event-edit-label">タイトル</span>
        <input
          type="text"
          className="event-edit-input"
          value={draft.title}
          onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          // eslint-disable-next-line jsx-a11y/no-autofocus -- 編集モードに入った直後、そのままタイトルを打ち始められるように
          autoFocus
        />
      </label>

      <label className="event-edit-field">
        <span className="event-edit-label">場所</span>
        <input
          type="text"
          className="event-edit-input"
          // 候補が1件も無いときは datalist 自体を出さず、list も付けない
          // (空のドロップダウンや宙に浮いた参照を作らないため)
          list={locationSuggestions.length > 0 ? locationListId : undefined}
          value={draft.location}
          onChange={(e) => setDraft({ ...draft, location: e.target.value })}
        />
        {locationSuggestions.length > 0 && (
          <datalist id={locationListId}>
            {locationSuggestions.map((suggestion) => (
              <option key={suggestion} value={suggestion} />
            ))}
          </datalist>
        )}
      </label>

      <label className="event-edit-field">
        <span className="event-edit-label">説明</span>
        <textarea
          className="event-edit-textarea"
          rows={3}
          value={draft.description}
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
        />
      </label>

      {/*
       * 予定あり/予定なし (2026-12-06、Google の transparency)。不在は常に予定ありなので出さない。
       * 説明の直後・終日の前に置く: 「その時間を埋めるか」は日時より先に決めたい内容の属性。
       */}
      {!isOoo && (
        <label className="event-edit-field">
          <span className="event-edit-label">表示</span>
          <select
            className="event-edit-input"
            value={draft.transparency ?? "opaque"}
            onChange={(e) =>
              setDraft({
                ...draft,
                transparency: e.target.value === "transparent" ? "transparent" : "opaque",
              })
            }
          >
            <option value="opaque">予定あり</option>
            <option value="transparent">予定なし</option>
          </select>
        </label>
      )}

      {canToggleAllDay && !isOoo && (
        <label className="event-edit-checkbox-field">
          <input
            type="checkbox"
            checked={draft.isAllDay}
            onChange={(e) => handleToggleAllDay(e.target.checked)}
          />
          終日
        </label>
      )}

      {isCreate && !isOoo && (
        <label className="event-edit-checkbox-field">
          <input
            type="checkbox"
            checked={draft.addMeet === true}
            onChange={(e) => setDraft({ ...draft, addMeet: e.target.checked })}
          />
          Google Meet の会議を追加
        </label>
      )}

      {draft.isAllDay ? (
        <div className="event-edit-datetime-row">
          <label className="event-edit-field">
            <span className="event-edit-label">開始日</span>
            <input
              type="date"
              className="event-edit-input"
              value={msToDateValue(draft.startMs, timeZone)}
              onChange={(e) =>
                setDraft({ ...draft, startMs: dateValueToMs(e.target.value, timeZone) })
              }
            />
          </label>
          <label className="event-edit-field">
            <span className="event-edit-label">終了日</span>
            <input
              type="date"
              className="event-edit-input"
              value={msExclusiveToDateValue(draft.endMs, timeZone)}
              onChange={(e) =>
                setDraft({ ...draft, endMs: dateValueToExclusiveEndMs(e.target.value, timeZone) })
              }
            />
          </label>
        </div>
      ) : (
        <div className="event-edit-datetime-row">
          <label className="event-edit-field">
            <span className="event-edit-label">開始</span>
            <input
              type="datetime-local"
              className="event-edit-input"
              value={msToDatetimeLocalValue(draft.startMs, timeZone)}
              onChange={(e) => {
                // WebKit(Mac アプリ)は、日時を打ち替えている途中に空の値で change を出す。無視する
                if (!e.target.value) return;
                setDraft({ ...draft, startMs: datetimeLocalValueToMs(e.target.value, timeZone) });
              }}
            />
          </label>
          <label className="event-edit-field">
            <span className="event-edit-label">終了</span>
            <input
              type="datetime-local"
              className="event-edit-input"
              value={msToDatetimeLocalValue(draft.endMs, timeZone)}
              onChange={(e) => {
                // WebKit(Mac アプリ)は、日時を打ち替えている途中に空の値で change を出す。無視する
                if (!e.target.value) return;
                setDraft({ ...draft, endMs: datetimeLocalValueToMs(e.target.value, timeZone) });
              }}
            />
          </label>
        </div>
      )}

      {/*
       * 書き込み先カレンダー (2026-07-29 全項目入力)。作成モードで候補が渡されたときだけ出す。
       * 選択肢が1つしかない (連携アカウント1つ・カレンダー1つ) 人には選ぶ意味が無いので出さない
       * ―― 既定 (resolveDefaultWriteTarget) がそのまま使われる。
       * 最後に置いてあるのは、既存の項目順 (編集モードの見た目) を1つも動かさないため。
       */}
      {calendarChoice && calendarChoice.options.length > 1 && (
        <label className="event-edit-field">
          <span className="event-edit-label">カレンダー</span>
          <select
            className="event-edit-input"
            value={calendarChoice.value}
            onChange={(e) => calendarChoice.onChange(e.target.value)}
          >
            {calendarChoice.options.map((opt) => (
              <option key={opt.key} value={opt.key}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      )}

      {validationError && <p className="event-edit-error">{validationError}</p>}
      {saveError && <p className="event-edit-error">{saveError}</p>}

      <div className="event-edit-actions">
        <button
          type="submit"
          className="event-edit-save-btn"
          disabled={submitting || validationError !== null}
        >
          {isCreate ? (submitting ? "作成中…" : "作成") : submitting ? "保存中…" : "保存"}
        </button>
        <button
          type="button"
          className="event-edit-cancel-btn"
          onClick={onCancel}
          disabled={submitting}
        >
          キャンセル
        </button>
      </div>
    </form>
  );
}
