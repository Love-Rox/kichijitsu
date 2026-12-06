// 詳細ポップオーバーのゲスト欄。EventDetailCard.tsx から移した (2026-12-06、移動のみ)。

import { useState } from "react";
import type { EventAttendee } from "../model/types";
import { GUEST_STATUS_LABEL, type GuestListView } from "../layout/guestList";
import { GuestNotOrganizerError, GuestSplitUnsupportedError, parseGuestEmailInput, splitRefusalMessage, type GuestChange, type GuestEmailError, type GuestScope } from "../sync/eventGuests";
import { PlaceIcon } from "./icons";

/** 入力の弾き方を日本語にする。理由ごとに違う文にするのは、直し方が違うため */
const GUEST_EMAIL_ERROR_TEXT: Record<GuestEmailError, string> = {
  empty: "メールアドレスを入力してください",
  invalid: "メールアドレスの形になっていません",
  tooLong: "メールアドレスが長すぎます",
  duplicate: "すでにゲストに入っています",
  self: "自分自身は追加できません",
};

/**
 * ゲスト (参加者) 欄 (2026-07-30、2026-07-31 に追加・削除を追加)。
 *
 * 見た目は既存の意匠に寄せてある ―― 見出しの体裁はカレンダー所属の列
 * (.event-detail-calendar-list) と同じ「上に区切り線を引いた小さな塊」、行の文字色は
 * 場所・説明と同じ薄墨。新しい色は一切足していない: 応答状態は**語彙と形**で表す
 * (参加/未定/不参加/未返信 の文言 + 不参加の打ち消し線 + 未返信/未定の淡さ)。
 * これは予定カード側の描き分け(未返信=輪郭だけ、不参加=打ち消し線、未定=淡い)と
 * 同じ読み方なので、利用者が新しい対応表を覚える必要が無い。
 *
 * **人数が多いときに詳細カードが破綻しない**ようにするのがこの欄の一番の設計点:
 *   - 畳んだ状態では先頭 GUEST_PREVIEW_COUNT 人だけ。残りは「他 N 人を表示」の中。
 *   - 開いても一覧自体に max-height を持たせて中でスクロールさせる(CSS 側)。
 *     ポップオーバー全体 (max-height 420px) を参加者だけで埋めてしまうと、その下の
 *     カレンダー所属・出欠ボタン・編集/削除に届かなくなるため。
 *
 * ## 通知メールを黙って送らない (2026-07-31)
 * ゲストを足す/外すと Google から**関係者全員にメールが飛ぶ** (sendUpdates=all)。
 * これは選ばせるべき設定に見えるが、**選ばせない**ことにした ―― 公式に、通知を
 * 送らない (`none`) と「events not syncing to external calendars or events being lost
 * altogether for some users」と警告があり、`externalOnly` でも Google カレンダー側の
 * 招待設定によっては相手に予定が現れない。つまり**この操作で安全な値は all しか無く**、
 * 選択肢を出すことは「壊れる選択肢」を出すことになる。
 * 代わりに、**押す前に必ず読める場所に書く**: 欄の中の注記と、ボタンの文言そのもの
 * (「招待して追加」「通知して外す」)。黙って送らない、が守っていること。
 *
 * @param view 参加者ゼロの予定では null。編集できるときはそれでも欄を出す (追加の入口)
 * @param onEditGuests 省略時は従来どおり表示のみ (呼び出し側が canEditGuests で判定済み)
 */
export function GuestSection({
  view,
  attendees,
  isRecurring,
  onEditGuests,
}: {
  view: GuestListView | null;
  attendees?: EventAttendee[];
  /** 繰り返しの予定なら、変更の適用範囲(この予定のみ/すべての予定)を選ばせる */
  isRecurring: boolean;
  onEditGuests?: (change: GuestChange, scope?: GuestScope) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  /** 既定は影響の小さい「この予定のみ」(「すべて」はシリーズ全員に通知が飛ぶ) */
  const [scope, setScope] = useState<GuestScope>("this");
  /** 「これ以降」の成功後に出す案内(分割の反映は次の同期で届く) */
  const [infoNote, setInfoNote] = useState<string | null>(null);
  const [draftEmail, setDraftEmail] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  /** 送信中のアドレス (追加でも削除でも)。二重送信 = 招待メールの重複を防ぐ */
  const [pending, setPending] = useState<string | null>(null);
  /** 「外しますか?」を出している行のアドレス。削除は取り返しがつかないので必ず2段階 */
  const [confirmingRemoval, setConfirmingRemoval] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const guests = view?.guests ?? [];
  // 畳んでいる間も「誰が招待されているか」は1行で見せる(表示名、無ければメール)。
  // 一覧(応答状態・外す導線)と入力欄は開いたときだけ(2026-11-07、PC で入力欄が大きいとの声)。
  const namesLine = guests.map((g) => g.label).join("、");
  const canToggle = Boolean(onEditGuests) || guests.length > 0;
  const toggleLabel = expanded
    ? "閉じる"
    : onEditGuests
      ? guests.length > 0
        ? "編集"
        : "追加"
      : "詳細";

  function runChange(change: GuestChange, key: string) {
    if (!onEditGuests || pending) return;
    setPending(key);
    setActionError(null);
    setInfoNote(null);
    onEditGuests(change, isRecurring ? scope : undefined)
      .then(() => {
        if (isRecurring && scope === "following") {
          setInfoNote("「これ以降」を新しい繰り返しに分けました。反映まで少しお待ちください。");
        }
        setDraftEmail("");
        setInputError(null);
        setConfirmingRemoval(null);
      })
      .catch((err) => {
        console.error("kichijitsu: guest edit failed", err);
        setActionError(
          err instanceof GuestNotOrganizerError
            ? "この予定のゲストは変更できません (主催者のみ)"
            : err instanceof GuestSplitUnsupportedError
              ? splitRefusalMessage(err.reason)
              : "変更できませんでした（元に戻しました）",
        );
      })
      .finally(() => setPending(null));
  }

  function handleAdd() {
    const parsed = parseGuestEmailInput(draftEmail, attendees);
    if (!parsed.ok) {
      setInputError(GUEST_EMAIL_ERROR_TEXT[parsed.reason]);
      return;
    }
    setInputError(null);
    runChange({ addEmails: [parsed.email] }, parsed.email);
  }

  return (
    <div className="event-detail-guests">
      <div className="event-detail-guests-head">
        {/* 参加者ゼロで編集できる予定は人数も内訳も出しようが無いので、見出しだけ置く */}
        <span className="event-detail-guests-count">{view ? view.countLabel : "ゲスト"}</span>
        {view?.summaryLabel && (
          <span className="event-detail-guests-summary">{view.summaryLabel}</span>
        )}
        {canToggle && (
          <button
            type="button"
            className="event-detail-text-btn event-detail-guests-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {toggleLabel}
          </button>
        )}
      </div>
      {!expanded && namesLine && <div className="event-detail-guests-names">{namesLine}</div>}
      {/*
       * 会議室・機材 (resource) は人ではないので一覧に混ぜず、場所行と同じピンアイコンで
       * 1行にまとめる(押さえてある部屋が分かればよく、部屋ごとの「応答状態」に意味は無い)。
       */}
      {view && view.rooms.length > 0 && (
        <div className="event-detail-guests-rooms">
          <PlaceIcon width={12} height={12} />
          {view.rooms.join("、")}
        </div>
      )}
      {expanded && guests.length > 0 && (
        <ul className="event-detail-guest-list is-expanded">
          {guests.map((guest) => (
            <li key={guest.key} className={`event-detail-guest is-${guest.responseStatus}`}>
              <span className="event-detail-guest-who">
                <span className="event-detail-guest-name">
                  {guest.label}
                  {guest.note && <span className="event-detail-guest-note">{guest.note}</span>}
                </span>
                {guest.subLabel && (
                  <span className="event-detail-guest-mail">{guest.subLabel}</span>
                )}
              </span>
              {/*
               * 右端は「応答状態」か「外す導線」のどちらか。確認中の行だけ状態の代わりに
               * 2段階目を出す ―― 行を増やさずに済み、どの人を外そうとしているかが動かない。
               *
               * ここだけ**問いかけの文が無い**のは意図的: 「誰を」は行そのものが示しており、
               * 「何をするか」はボタンの文言 (「通知して外す」) が兼ねる。狭い右端に
               * 「外しますか?」を足すと名前を押し出してしまう。この非対称のため、他の
               * 2段階確認 (settings/ConfirmActionControl.tsx) とは畳んでいない ――
               * disabled も欄ぜんたいで共有する pending (追加の送信中も止まる)、失敗表示も
               * 入力エラーと同じ欄の下、と土台から違う。
               */}
              {onEditGuests && guest.removable && confirmingRemoval === guest.email ? (
                <span className="event-detail-guest-confirm">
                  <button
                    type="button"
                    className="event-detail-text-btn"
                    disabled={pending !== null}
                    onClick={() => runChange({ removeEmails: [guest.email!] }, guest.email!)}
                  >
                    通知して外す
                  </button>
                  <button
                    type="button"
                    className="event-detail-text-btn"
                    disabled={pending !== null}
                    onClick={() => setConfirmingRemoval(null)}
                  >
                    やめる
                  </button>
                </span>
              ) : (
                <span className="event-detail-guest-status">
                  {GUEST_STATUS_LABEL[guest.responseStatus]}
                  {onEditGuests && guest.removable && (
                    <button
                      type="button"
                      className="event-detail-guest-remove"
                      aria-label={`${guest.label} を外す`}
                      disabled={pending !== null}
                      onClick={() => {
                        setActionError(null);
                        setConfirmingRemoval(guest.email!);
                      }}
                    >
                      ×
                    </button>
                  )}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {expanded && onEditGuests && isRecurring && (
        <div className="event-detail-guests-scope" role="group" aria-label="ゲストを変える範囲">
          {(
            [
              ["this", "この予定のみ"],
              ["following", "これ以降"],
              ["all", "すべての予定"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="event-detail-guests-scope-btn"
              aria-pressed={scope === value}
              disabled={pending !== null}
              onClick={() => setScope(value)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {expanded && onEditGuests && (
        <div className="event-detail-guest-add">
          <input
            type="email"
            className="event-edit-input event-detail-guest-input"
            placeholder="メールアドレスを追加"
            aria-label="ゲストのメールアドレス"
            value={draftEmail}
            disabled={pending !== null}
            onChange={(e) => {
              setDraftEmail(e.target.value);
              if (inputError) setInputError(null);
            }}
            onKeyDown={(e) => {
              // ポップオーバーの Escape (閉じる) は殺さない。Enter だけ拾って追加する
              if (e.key === "Enter") {
                e.preventDefault();
                handleAdd();
              }
            }}
          />
          <button
            type="button"
            className="event-detail-text-btn event-detail-guest-add-btn"
            disabled={pending !== null || draftEmail.trim() === ""}
            onClick={handleAdd}
          >
            招待して追加
          </button>
        </div>
      )}
      {expanded && onEditGuests && (
        // 「黙ってメールを送らない」ための注記。押す前に必ず目に入る位置に置く
        <p className="event-detail-guest-note-line">
          {isRecurring && scope === "all"
            ? "追加・外すと、シリーズ全体のゲスト全員に Google から通知メールが届きます。"
            : isRecurring && scope === "following"
              ? "この回から先を新しい繰り返しに分けます。ゲスト全員に Google から通知メールが届きます。"
              : "追加・外すと、Google からゲスト全員に通知メールが届きます。"}
        </p>
      )}
      {infoNote && <p className="event-detail-guest-note-line">{infoNote}</p>}
      {inputError && <p className="event-detail-guest-error">{inputError}</p>}
      {actionError && <p className="event-detail-guest-error">{actionError}</p>}
    </div>
  );
}
