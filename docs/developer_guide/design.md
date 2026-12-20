# 設計概要（MVP）

## 方針
- まずは最小機能（採点→集計→順位表示）に限定する。
- サーバーレス前提で、**AWS Amplify Gen 2 + AWS AppSync(GraphQL) + Amazon DynamoDB** を本流とする。
- 「誰かが投票した瞬間に他の参加者へ反映」を実現するため、**AppSync Subscription** を利用する。
- ランキング（1,1,3方式）は候補数が小さいため、**クライアント側で純粋関数として計算**する。

## 構成
- フロントエンド: `web/`（静的HTML + JS。スマホブラウザで動く）
- バックエンド: Amplify Gen 2（TypeScriptでIaC）
  - Data: AppSync(GraphQL) + DynamoDB
  - Auth: Cognito（Identity Pool によるゲスト/IAM）
  - Hosting: Amplify Hosting（静的配信）

※ 既存の `backend/` はローカル実験や代替実装として残し得るが、本設計の本流は **AppSync(GraphQL)** とする。

## 主要モジュール（フロントエンド）
- `web/src/app.js`
  - AppSync への接続（Amplify client config 読み込み）
  - 候補一覧取得、投票送信、Subscription購読
  - ランキング計算（1,1,3方式）

### 参加者モード（URLベース）
- 参加者向けには `/?eventId=<イベントID>` の形式でリンクを配布する。
- フロントはクエリのイベントIDを読み取り、共有リンクでは参加登録と結果を表示する。採点の入力と保存には、そのイベントでの参加登録が必要になる。

#### 参加者向けリンク（次回は即採点）
- 参加登録が成功したら、履歴の現在のURLを参加者専用リンクで置き換える。
- イベントIDはクエリに、登録済みの表示名と参加者トークンはURLフラグメントに含める。
- 再読み込みや再訪問時は、イベントIDとトークンで登録済み参加者を照合し、その参加者の保存済み採点を復元する。
- イベントの共有リンクと、参加者専用リンクの形式は既存のものを使う。

## バックエンドリソース（Amplify Gen 2）
Amplify Gen 2 の `resource.ts` で定義する。

### データモデル（概念）
- Event
  - `title`
- Candidate
  - `eventId`
  - `name`
  - `totalScore`（既存のカスタムMutationが更新する集計フィールド）
- Vote
  - `eventId`
  - `candidateId`
  - `score`（整数）
  - `voterId`（採点した参加者のトークン）
- Participant（参加時の表示名保持）
  - `eventId`
  - `voterId`（参加者トークン）
  - `displayName`

### 認証（MVP）
- アカウント登録なしで使うため、**未認証ID（ゲスト）** を採用する。
- クライアントは Cognito Identity Pool から IdentityId を取得し、IAM署名（SigV4）で AppSync を呼ぶ。
- 参加者トークンで、イベント内の表示名と採点を対応づける。

## 結果表示
- 結果の取得時に、同じイベント内の参加者と採点を参加者トークンで照合する。参加登録に紐づく票を対象ごとに合算する。
- 参加者と対象が同じ票を複数取得した場合は、最新の票を使う。個人別の順位にも同じ票を使い、全員合計と個人別の内訳が一致するようにする。
- レコードはページの末尾まで取得する。この集計は既存の保存データに対しても適用される。
