// 詳細ポップオーバーの色・出欠・削除の部品。EventDetailCard.tsx から移した (2026-12-06、移動のみ)。

import type { RecurrenceScope } from "../sync/recurrenceScope";
import { useState } from "react";
import type { RsvpResponseStatus } from "@kichijitsu/shared";
import { calendarKey } from "../layout/keys";
import { RsvpNotAttendeeError } from "../sync/eventRsvp";
import type { CalendarInfo } from "./calendarInfo";
import { EventColorSection } from "./EventColorSection";
import type { EventDetailSubject } from "./EventDetailCard";

/** 色の選択欄に、今の色とカレンダーの色(個別色を外したときの表示色)を渡す薄い橋渡し */
export function ColorSectionForSubject({
  subject,
  calendarLookup,
  onSetColor,
}: {
  subject: EventDetailSubject;
  calendarLookup: Map<string, CalendarInfo>;
  onSetColor: (
    colorId: string | null,
    calendarColor: string,
    scope: RecurrenceScope,
  ) => Promise<void>;
}) {
  const color = subject.color ?? "var(--c-unknown-calendar)";
  const calendarColor =
    (subject.accountId && subject.calendarId
      ? calendarLookup.get(calendarKey(subject.accountId, subject.calendarId))?.backgroundColor
      : undefined) ?? color;
  return (
    <EventColorSection
      color={color}
      hasCustomColor={subject.hasCustomColor}
      calendarColor={calendarColor}
      isRecurring={!!subject.seriesId}
      onSetColor={onSetColor}
    />
  );
}

/**
 * 出欠 (RSVP) ボタン (フェーズ2、2026-07-22)。参加/未定/不参加の3択で、現在の自分の
 * 返信をハイライトする(Notion カレンダー風、ユーザー要望)。選択中は朱、非選択は
 * 墨/薄墨(朱は唯一アクセント原則、brand/README.md)。押している間はボタンを disabled にして
 * 二重送信を防ぎ、失敗時はインラインでエラーを出す(422 は専用メッセージ)。
 */
export function RsvpButtons({
  current,
  onRsvp,
}: {
  current: RsvpResponseStatus;
  onRsvp: (status: RsvpResponseStatus) => Promise<void>;
}) {
  const [pending, setPending] = useState<RsvpResponseStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const options: { status: RsvpResponseStatus; label: string }[] = [
    { status: "accepted", label: "参加" },
    { status: "tentative", label: "未定" },
    { status: "declined", label: "不参加" },
  ];

  function handleClick(status: RsvpResponseStatus) {
    if (status === current || pending) return;
    setPending(status);
    setError(null);
    onRsvp(status)
      .catch((err) => {
        console.error("kichijitsu: rsvp failed", err);
        setError(
          err instanceof RsvpNotAttendeeError ? "この予定には返信できません" : "返信に失敗しました",
        );
      })
      .finally(() => setPending(null));
  }

  return (
    <div className="event-detail-rsvp">
      <span className="event-detail-rsvp-label">出欠</span>
      <div className="event-detail-rsvp-buttons" role="group" aria-label="出欠の返信">
        {options.map((opt) => (
          <button
            key={opt.status}
            type="button"
            className={
              current === opt.status ? "event-detail-rsvp-btn is-selected" : "event-detail-rsvp-btn"
            }
            aria-pressed={current === opt.status}
            disabled={pending !== null}
            onClick={() => handleClick(opt.status)}
          >
            {opt.label}
          </button>
        ))}
      </div>
      {error && <span className="event-detail-rsvp-error">{error}</span>}
    </div>
  );
}

type DeleteControlState = "idle" | "confirming";

/**
 * 詳細ポップオーバーの「削除」導線。window.confirm を使わないインライン2段階確認
 * (settings/ConfirmActionControl.tsx と同じ流儀)。
 *
 * **同じ流儀だが、そこへは畳んでいない**: ConfirmActionControl は「実行中に両ボタンを
 * disabled にし、失敗したら行に失敗表示を出す」ための非同期の状態機械が本体で、
 * こちらは下のとおり**非同期を待たない** (押した瞬間に閉じる) ため実行中も失敗表示も
 * 存在せず、共有できるのは span と2つのボタンという見た目だけになる。理由の詳細は
 * settings/ConfirmActionControl.tsx の冒頭コメント (適用範囲) を参照。
 *
 * 削除自体は楽観的 (App.tsx の handleDeleteOccurrence が即座に occurrence を消す) なので、
 * このコンポーネントは非同期の完了を待たない — 確定操作で onDelete() を呼んだら
 * そのままポップオーバーを閉じる (onDeleted、失敗時の通知は App.tsx の saveError トースト)。
 * (opensDialog のときだけ handleDeleteOccurrence はすぐには消さず、確認ダイアログを
 * 開いてから消す ―― どちらにせよここは「呼んで閉じる」で変わらない。)
 *
 * opensDialog (2026-07-31 の askGuestNotify を、2026-11-09 に繰り返し予定の削除の範囲にも使うよう改名) が true のときだけ、この**インライン確認を省いて**そのまま
 * onDelete() を呼ぶ ―― 呼び出し側が確認ダイアログ (MoveConfirmDialog purpose='delete') を
 * 開き、「削除するか」と「ゲストへの通知」をまとめて訊くため。ここで「削除しますか?」を
 * 出してからダイアログでもう一度「削除しますか?」を出すと、同じ問いが2回続くうえ押す回数も
 * 3回に増える。**問いかけの場所が変わるだけで、回数は2回のまま**にしてある。
 * false のときは 2026-07-31 以前と1文字も変わらない (削除のほとんどがこちら)。
 */
export function EventDeleteControl({
  onDelete,
  onDeleted,
  opensDialog = false,
}: {
  onDelete: () => void;
  onDeleted: () => void;
  opensDialog?: boolean;
}) {
  const [state, setState] = useState<DeleteControlState>("idle");

  if (state === "confirming") {
    return (
      <span className="event-detail-delete-confirm">
        削除しますか？
        <button
          type="button"
          className="event-detail-text-btn"
          onClick={() => {
            onDelete();
            onDeleted();
          }}
        >
          削除する
        </button>
        <button type="button" className="event-detail-text-btn" onClick={() => setState("idle")}>
          やめる
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="event-detail-text-btn event-detail-delete-btn"
      onClick={() => {
        if (!opensDialog) {
          setState("confirming");
          return;
        }
        // 確認はこのあと開く確認ダイアログが引き受ける (上のコメント参照)。
        // ポップオーバーは先に閉じる ―― ダイアログはモーダルで画面中央に出るため、
        // 背後にカードが残っていても操作できず、閉じたほうが読みやすい。
        onDelete();
        onDeleted();
      }}
    >
      削除
    </button>
  );
}
