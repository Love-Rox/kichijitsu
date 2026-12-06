## チーム開発（taskboard + Agent Teams）

- 人間とAIが共有するタスクボードがMCPサーバー `taskboard` として接続されている。ボードのツールを呼ぶときは `as` に自分の名前（リードは "lead"、メンバーはチームメイト名）を入れる。
- チーム内の作業分担は Agent Teams の共有タスクリスト（TaskCreate / TaskUpdate）で行う。hooks でボードに反映されるのは、タスクの作成（メンバーが作ったものはそのメンバーの担当・doing になる）と完了（done）だけ。レビュー待ち・PR の URL・担当の付け替えは `board_update_task` で自分で書く。
- 人間や別セッションが起票したタスク・バグはボードにある。手が空くと hooks が自動で次のボードのタスクを割り当てる。
- 各メンバーは必ず自分の git worktree（`../wt-<名前>`）で作業し、1タスク1PRにする。
- 人間の判断が必要なときは推測せず `board_ask_human` を使い、回答を待たずに別の作業へ移る。回答は `board_read_messages` で届く。答えがないと先に進めないときは `wait_minutes` を付けて、その場で回答を待つ。
- マージは人間が行う（許可がボードに書かれた場合を除く）。
- hooks はボードに届かなくても何も言わずに終わる（Claude を止めないため）。作ったタスクや完了がボードに出ていなければ、`board_list_tasks` で確かめ、足りないものを `board_create_task` / `board_update_task` で直す。続くようなら、ボードが動いているか（`curl -s ${TASKBOARD_URL:-http://127.0.0.1:4747}/api/projects`）と、`.claude/taskboard.json` の project・`.mcp.json` の URL が同じ slug かを人間に伝える。
