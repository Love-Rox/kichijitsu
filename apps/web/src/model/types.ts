/** occurrence の出自。UI はソースをほぼ意識せず、source と link だけで扱う */
export type OccurrenceSource = "local" | "google" | "github";

/**
 * 予定あり/予定なし (2026-12-06、Google の events.transparency)。"opaque" = 予定あり、
 * "transparent" = 予定なし。**未設定は "opaque" 扱い** (Google の既定)。model 層は
 * protocol.ts に依存しないので、EventReminders 等と同じく値の集合だけをここに写してある。
 */
export type EventTransparency = "opaque" | "transparent";

/** クリックで元リソース（GitHub の PR 等）へ飛ぶための参照 */
export interface OccurrenceLink {
  url: string;
  label?: string;
}

/**
 * 予定の参加者 (ゲスト) 1件 (2026-07-30)。GoogleEventDTO.attendees[] (EventAttendeeDTO) を
 * そのまま写した形だが、GitHubItemType 等と同じ流儀で **model 層は protocol.ts に依存しない**
 * ため、ここに独立して定義する(構造は同じなので mapGoogle.ts は値をそのまま渡すだけ)。
 *
 * 持つのは「誰が・どう返事したか」を読むのに要る5項目だけ ―― 表示名・メール・応答状態・
 * 主催者か・自分か。加えて会議室の判別 (resource) を持つ。**参加者は1予定に数十人入りうえ、
 * その全部が IndexedDB に載る**ので、comment/additionalGuests/optional/profile id といった
 * 画面に出さない値は最初から運ばない(サーバー側 EventAttendeeDTO のコメント参照)。
 *
 * 表示用の整形 (並び替え・人数・会議室の分離・ラベルの決定) は layout/guestList.ts の
 * 純関数が行う ―― この型は「Google から来たものをそのまま持つ」だけに留める。
 */
export interface EventAttendee {
  /** Google の attendee.email。表示名が無いときの表示と、同一性の判定に使う */
  email?: string;
  /** Google の attendee.displayName。連絡先に登録が無い相手だと付いてこない */
  displayName?: string;
  /** 未返信は "needsAction"。Google が値を返さないこともある(その場合 undefined) */
  responseStatus?: "accepted" | "declined" | "tentative" | "needsAction";
  /** 自分自身の行 (attendee.self)。詳細カードは「自分」と明示して先頭付近に出す */
  self?: boolean;
  /** 主催者の行 (attendee.organizer)。event 直下の organizer とは別に attendees にも現れる */
  organizer?: boolean;
  /** 会議室・機材 (attendee.resource)。**人ではない**ので人数にも出欠集計にも含めない */
  resource?: boolean;
}

/**
 * 予定ごとのリマインダー設定 (2026-07-31)。GoogleEventDTO.reminders (EventRemindersDTO) を
 * そのまま写した形。EventAttendee と同じく **model 層は protocol.ts に依存しない**流儀で
 * ここに独立して定義する (構造が同じなので mapGoogle.ts は値をそのまま渡すだけ)。
 *
 * 3つの状態を取り違えないための判別可能ユニオン:
 *   - `{ useDefault: true }` … カレンダーの既定リマインダーに従う (分数はこの予定には無い。
 *                              CalendarListEntryDTO.defaultReminderMinutes から解決する)
 *   - `{ minutes: [] }`      … **リマインダーを1つも設定していない** (= 通知しないが正解)
 *   - このフィールド自体が無い … まだ同期していない (バックフィル世代6以前に取り込んだ予定) か、
 *                              そもそも Google 由来でない予定 (kichijitsu 内で作った予定・デモ)
 *
 * 解決 (この設定 + カレンダー既定 + 端末の設定 → 実際に何分前に出すか) は
 * sync/reminderSchedule.ts の純関数が行う。この型は「Google から来たものをそのまま持つ」だけ。
 */
export type EventReminders = { useDefault: true } | { minutes: number[] };

/**
 * 展開済み occurrence。IndexedDB に入る最小単位で、UI はこれだけを読む。
 * 時刻は epoch ms (UTC instant) — IndexedDB の範囲インデックスは数値が最速。
 * タイムゾーン変換は表示層で Temporal を使って行う。
 */
export interface Occurrence {
  id: string;
  /** 繰り返しシリーズ由来なら親 series の id、単発なら null */
  seriesId: string | null;
  title: string;
  startMs: number;
  endMs: number;
  color: string;
  /**
   * true なら color はイベント個別色 (Google の colorId 由来) で、表示時も
   * そのまま使う。false/undefined なら color は同期時点のフォールバック焼き込み値
   * に過ぎず、表示は calendarLookup のカレンダー色を優先する
   * (layout/eventColors.ts の resolveDisplayColor 参照)
   */
  hasCustomColor?: boolean;
  source: OccurrenceSource;
  link?: OccurrenceLink;
  /**
   * シリーズ由来の場合のみ: 展開時の元の開始時刻 (epoch ms)。
   * ドラッグ等で startMs が変わっても不変で、InstanceOverride との対応付けに使う
   */
  originalStartMs?: number;
  /** Google 由来のみ: どのアカウントのどのカレンダーか。表示トグルと削除の単位 */
  accountId?: string;
  calendarId?: string;
  /** 同一予定の集約キー (Google iCalUID)。共有・招待の重複表示をまとめる */
  iCalUID?: string;
  /** ホバー/詳細表示用。location は会議室・住所・URL 等 */
  location?: string;
  description?: string;
  /**
   * カレンダーブロック機能 (docs/blocking.md) が生成した mirror (`予定あり`、
   * extendedProperties.private.kichijitsuMirror='1') かどうか。true は
   * mapGoogle.ts が付与する。省略時は undefined (=false 相当、通常の予定や
   * ユーザーが手動で作った「予定あり」はこのフラグを持たない)。
   * UI (EventBlock.tsx) はこれを見て「自動生成」の印と説明文を出す。
   */
  isMirror?: boolean;
  /**
   * 不在レール表示 (2026-07-22)。Google の eventType==='outOfOffice' な予定かどうか。
   * true は mapGoogle.ts が付与する(isMirror と同じ流儀: 判定の複雑さ・GoogleEventDTO
   * への依存を model 層に持ち込まず、bool 1個に潰してから渡す)。
   * UI (DayColumn.tsx) はこれを見て、通常の予定カードとして描画する代わりに
   * 日列端の専用レールへ振り分ける(packColumns の入力からも除外する)。
   * isMirror と同じく、繰り返し予定 (EventSeries 経由の展開) には現状付与しない
   * (Google の不在予定が実際に繰り返しになるケースは稀なため v1 では対象外。
   * 繰り返しで来た場合はこのフラグが立たず、従来通りの予定カードとして描画される)。
   */
  isOutOfOffice?: boolean;
  /**
   * 参加ステータス表示 (RSVP、2026-07-22)。GoogleEventDTO.selfResponseStatus をそのまま写す
   * (isOutOfOffice と同じ流儀: 判定の複雑さを model 層に持ち込まず、mapGoogle.ts が既に
   * 解決済みの値をそのまま渡す)。attendees の無い自分の予定は undefined のまま ―― UI
   * (EventBlock.tsx) はこの場合、参加ステータスによる表示の出し分けを一切行わない
   * (要件: 「attendees の無い自分の予定は従来どおり通常表示」)。
   */
  responseStatus?: "accepted" | "declined" | "tentative" | "needsAction";
  /**
   * 参加ステータス表示 (RSVP、2026-07-22)。GoogleEventDTO.isOrganizer をそのまま写す。
   * 「不参加を表示」フィルタのサブオプション「自分が主催の予定は残す」の判定
   * (sync/declinedVisibility.ts の shouldHideDeclined) に使う。
   */
  isOrganizer?: boolean;
  /**
   * 参加ステータス表示 (RSVP、2026-07-22)。GoogleEventDTO.hasConference をそのまま写す。
   * true なら EventBlock/EventDetailCard がビデオアイコン(会議リンクあり)を出す。
   */
  hasConference?: boolean;
  /**
   * 会議参加 URL (2026-07-25)。GoogleEventDTO.conferenceUrl をそのまま写す (hasConference と
   * 同じ流儀・同じ伝播パス)。Google Meet やカレンダーのアドオン経由の Zoom/Teams は URL が
   * location ではなくここにしか入らないため、UI (EventBlock/EventDetailCard) は
   * layout/meetingLinks.ts の resolveMeetingUrl(conferenceUrl, location) で「開くべき URL」を
   * 決める。hasConference が true でも undefined のことがある (電話参加のみの会議など)。
   */
  conferenceUrl?: string;
  /**
   * 勤務場所 (workingLocation) の控えめ表示 (2026-07-22)。Google の
   * eventType==='workingLocation' な予定かどうか。true は mapGoogle.ts が付与する
   * (isOutOfOffice と全く同じ伝播: buildSingle/buildAllDay/buildSeries/buildOverride の
   * 4パス、繰り返しにも対応)。isOutOfOffice と違い専用レールへは分離しない ―― 通常の
   * カード/バーとして packColumns/packDayBars の行詰めに乗せてよいが、UI 側
   * (AllDayBar.tsx/MonthView.tsx/EventBlock.tsx) がこのフラグを見て「主張しすぎない」
   * 控えめな見た目に差し替える(色チップ・左ボーダー・背景なしの薄墨テキストのみ、
   * ユーザー要望「他の予定を邪魔しないくらいに」)。
   */
  isWorkingLocation?: boolean;
  /**
   * 参加者 (ゲスト) 一覧 (2026-07-30)。GoogleEventDTO.attendees をそのまま写す
   * (responseStatus/isOrganizer と同じ伝播パス ―― mapGoogle.ts の rsvpFields)。
   * 参加者のいない予定 (自分だけの予定) はキー自体を持たない。
   * responseStatus/isOrganizer はこの配列から Google 側で導かれた**派生値**で、
   * 冗長に見えるが両方持つ: 派生値は attendees が打ち切られていても必ず正しい。
   */
  attendees?: EventAttendee[];
  /**
   * attendees が全員ぶんではない (2026-07-30)。サーバー側の件数上限 (MAX_DTO_ATTENDEES)
   * で切り詰められた場合などに立つ。true のとき表示側は人数を断定せず「〜人以上」と出す。
   */
  attendeesOmitted?: boolean;
  /**
   * 予定ごとのリマインダー設定 (2026-07-31)。GoogleEventDTO.reminders をそのまま写す。
   * デスクトップ版の通知 (sync/reminderSchedule.ts) だけが読む。
   *
   * **終日予定 (AllDayOccurrence) には持たせていない**: 終日予定には「何分前」の基準になる
   * 時刻が無いため通知の対象外で (isReminderTarget 参照)、持っても読む側がいない。
   * attendees のように「全パスへ同じ形で流す」より、読まれない配列を全端末の IndexedDB に
   * 積まないほうを採った。終日にも通知を出すことにした時点で AllDayOccurrence へ足せばよい。
   */
  reminders?: EventReminders;
  /**
   * 予定あり/予定なし (2026-12-06)。GoogleEventDTO.transparency を写す。**"transparent"
   * (予定なし) のときだけ載せる** (Google も「予定あり」の既定は省略して返すため、
   * 圧倒的多数の予定に冗長なキーを積まない)。未設定は予定あり。
   */
  transparency?: EventTransparency;
}

/**
 * 終日予定は時刻を持たない日付として別レイヤーで扱う（UTC変換に巻き込まない）。
 * startDate/endDate は ISO 8601 calendar date (YYYY-MM-DD) の文字列で、
 * 両端 inclusive (endDate 当日を含む) — Google の end.date は排他的だが、
 * mapGoogle が取り込み時に inclusive へ正規化してここに格納する。
 */
export interface AllDayOccurrence {
  id: string;
  /** 繰り返しシリーズ由来なら親 series の id。終日の繰り返しは初版未対応のため常に null */
  seriesId: string | null;
  title: string;
  /** ISO 8601 calendar date, e.g. "2026-07-19" (開始日、inclusive) */
  startDate: string;
  /** ISO 8601 calendar date (終了日、inclusive。単日イベントは startDate と同じ) */
  endDate: string;
  color: string;
  /** Occurrence.hasCustomColor と同じ意味 (resolveDisplayColor 参照) */
  hasCustomColor?: boolean;
  source: OccurrenceSource;
  link?: OccurrenceLink;
  /** Google 由来のみ: どのアカウントのどのカレンダーか。表示トグルと削除の単位 */
  accountId?: string;
  calendarId?: string;
  /** 同一予定の集約キー (Google iCalUID)。共有・招待の重複表示をまとめる */
  iCalUID?: string;
  /** ホバー/詳細表示用 */
  location?: string;
  description?: string;
  /** Occurrence.isMirror と同じ意味 (カレンダーブロック機能の自動生成 mirror かどうか) */
  isMirror?: boolean;
  /** Occurrence.isOutOfOffice と同じ意味 (不在レール表示、2026-07-22)。 */
  isOutOfOffice?: boolean;
  /** Occurrence.responseStatus と同じ意味 (参加ステータス表示、2026-07-22)。 */
  responseStatus?: "accepted" | "declined" | "tentative" | "needsAction";
  /** Occurrence.isOrganizer と同じ意味 (参加ステータス表示、2026-07-22)。 */
  isOrganizer?: boolean;
  /** Occurrence.hasConference と同じ意味 (参加ステータス表示、2026-07-22)。 */
  hasConference?: boolean;
  /** Occurrence.conferenceUrl と同じ意味 (会議参加 URL、2026-07-25)。 */
  conferenceUrl?: string;
  /** Occurrence.isWorkingLocation と同じ意味 (勤務場所の控えめ表示、2026-07-22)。 */
  isWorkingLocation?: boolean;
  /** Occurrence.attendees と同じ意味 (参加者の表示、2026-07-30)。 */
  attendees?: EventAttendee[];
  /** Occurrence.attendeesOmitted と同じ意味 (参加者の表示、2026-07-30)。 */
  attendeesOmitted?: boolean;
  /** Occurrence.transparency と同じ意味 (予定あり/予定なし、2026-12-06)。 */
  transparency?: EventTransparency;
}

/**
 * Google タスク (docs/google-tasks.md、2026-07-20)。due は日付精度のみ有効
 * (時刻は Google API 側で捨てられる) なので、AllDayOccurrence と同様に
 * 日付レーンに表示する — が、タスクは繰り返し・複数日にまたがることがなく
 * 完了状態を持つ点が終日予定と違うため、別の軽量な型として持つ。
 *
 * id 規則: `t:<accountId>:<taskListId>:<taskId>` (mapGoogle 系の `g:...` と同じ思想)。
 * accountId/taskListId は id から再パースせず、フィールドとしてそのまま持つ
 * (書き戻し・表示トグルの両方でそのまま使えるようにするため)。
 */
export interface TaskItem {
  id: string;
  accountId: string;
  taskListId: string;
  title: string;
  /** ISO 8601 calendar date (YYYY-MM-DD)。due 無しタスクは null (v1 は日付レーンに表示しない) */
  dueDate: string | null;
  status: "needsAction" | "completed";
  notes?: string;
}

/**
 * GitHub 連携 (docs/github-integration.md フェーズ①、2026-07-20) の1アイテム。
 * milestone / issue / PR の種別を表す。TaskItem.status のように、web 側の
 * モデル層は wire DTO (GitHubItemDTO) から意図的に切り離す (protocol.ts に依存しない)。
 */
export type GitHubItemType = "milestone" | "issue" | "pr" | "release";

/**
 * GitHubItemDTO の保存用モデル。Occurrence/TaskItem と違い、DTO から構造を
 * 変換する必要が無い (id/type/title/dateMs/repo/number/url/milestoneTitle を
 * そのまま持つだけ) ため、フィールド構成は DTO と同一。
 *
 * 展開ウィンドウの概念が無く(AllDayOccurrence/TaskItem と同様)、取得の都度
 * 全件で置き換える運用(サーバーが GitHub アイテムを永続化しないため、
 * 毎回のフェッチが常に完全なスナップショットになる)。
 *
 * release アイテム(docs/github-integration.md フェーズ④「first cut」、2026-07-20)は
 * milestoneTitle を持たず、number は常に 0(GitHub の release には issue 的な番号が無いため、
 * 一意性は id のタグ由来部分が担う)。
 */
export interface GitHubItem {
  id: string;
  type: GitHubItemType;
  title: string;
  /** 期日 (milestone の due_on を epoch ms 化したもの)。issue/PR は所属 milestone の期日を継承する */
  dateMs: number;
  /** "owner/repo" */
  repo: string;
  number: number;
  /** html_url。クリックで新規タブで開く */
  url: string;
  /** issue/PR が属する milestone のタイトル。milestone 自身のアイテムには付かない */
  milestoneTitle?: string;
}

/**
 * 予定タイムブロック (docs/github-integration.md「時間計測」増分1、2026-07-20)。
 * 作業キュー(GitHubWorkItemDTO)の項目をグリッドへドラッグして作る、**Google に一切
 * 書き戻さないローカル専用**の予定。Occurrence/AllDayOccurrence とは別の独立ストア・
 * 別 IndexedDB store (`plannedBlocks`) に置くことで、Google 同期 (applySync 等) の
 * 全消し→全書き込みに巻き込まれない(=同期のたびに消えたりしない)。
 *
 * linkedItemId で紐づく元の GitHubWorkItemDTO はサーバー側で永続化されず作業キューが
 * 消えても表示を保てるよう、表示に必要な最小限 (itemType/title/repo/number/url) を
 * 非正規化してこちら側にも持つ。実績(commit)との突き合わせ・レポートは増分2でやる
 * (このモデルは「予定」のみ、実績フィールドは持たない)。
 */
export interface PlannedBlock {
  id: string;
  startMs: number;
  endMs: number;
  /** 紐づく GitHubWorkItem の id (`ghq:{owner}/{repo}:{issue|pr}:{number}`) */
  linkedItemId: string;
  itemType: "issue" | "pr";
  title: string;
  /** "owner/repo" */
  repo: string;
  number: number;
  /** html_url。クリックで新規タブに開く */
  url: string;
}

/**
 * 手動タイマーで記録する実績エントリ (docs/github-integration.md「時間計測」増分2、
 * 2026-07-20)。PlannedBlock が「予定」を表すのに対し、こちらは「実績」— ▶/⏹ の
 * 手動操作で作られる、**Google に一切書き戻さないローカル専用**の時間記録。
 *
 * PlannedBlock と同じく、レポートが元の作業アイテムが消えた後も成立するよう
 * itemType/title/repo/number/url を非正規化して持つ。同一 linkedItemId につき
 * 複数の TimeEntry を持てる(同時に複数 item を並行計測できる、単一走行の制約は無い)。
 * ただし同一 linkedItemId で endMs===null (走行中) のエントリは高々1件
 * (store.isRunning/getRunningEntries が前提とする不変条件、二重防止は App 側のハンドラが担う)。
 *
 * commit からの実績自動推定は増分3の別データ(このモデルは手動タイマーのみを表す)。
 */
export interface TimeEntry {
  id: string;
  /** 紐づく GitHub 作業アイテムの id (PlannedBlock.linkedItemId と同じ体系) */
  linkedItemId: string;
  itemType: "issue" | "pr";
  title: string;
  /** "owner/repo" */
  repo: string;
  number: number;
  /** html_url。クリックで新規タブに開く */
  url: string;
  startMs: number;
  /**
   * null = 走行中。実績 UX 刷新フェーズ5b(2026-07-23)以降、走行中状態はサーバー開区間
   * (GET /api/work-logs/open)を射影した TimeEntry として表す(endMs は常に null)。
   * 確定済み(endMs 非 null)の実績は work_logs 側で扱い、このモデルには入らない。
   */
  endMs: number | null;
}
