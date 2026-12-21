# m1
Saiten Web App

## 別PCでの作業再開

- 実装検証・デプロイ作業の続き手順: [docs/developer_guide/validation_and_deploy_next_steps.md](docs/developer_guide/validation_and_deploy_next_steps.md)

## ローカル実行（本流: Amplify Gen 2 + AppSync）

本MVPの本流は **Amplify Gen 2 + AppSync(GraphQL) + DynamoDB + Cognito(ゲスト/IAM)** です。

### 1) 依存関係
- Node.js（`npx` が使えること）

### 2) Sandbox起動（バックエンド）
- `npm install`
- `npm run sandbox`

`amplify_outputs.json` が生成されます（フロントはこれを読み込みます）。

monorepo のため、以下のように `web/public` へ直接出力しておくとコピー不要です。

- `npm run sandbox -- --outputs-out-dir web/public --outputs-format json`

### 3) Web起動
- `cd web`
- `npm install`
- `npm run dev`

ブラウザで `http://localhost:8000/` を開きます。

## ローカル実行（代替: REST版バックエンド）

このリポジトリにはローカル実験/代替実装として `backend/` に FastAPI + DynamoDB ストアがあります。

### 1) 環境変数
- `config/.env_sample` を `config/.env` にコピーし、必要に応じて編集します。
	- `STORE_BACKEND=dynamodb`
	- `DDB_TABLE_NAME=m1` など

### 2) テーブル作成（初回のみ）
`backend/` で以下を実行します。

- `cd backend`
- `uv sync --extra dev`
- `uv run python scripts/create_dynamodb_table.py`

### 3) 起動
- `cd backend`
- `uv run uvicorn --app-dir src m1.main:app --reload --port 8000`

## メモ
- デフォルトは in-memory 永続化です。
- DynamoDBを使う場合は `config/.env_sample` を参照。

## ローカル回帰テスト

Node.js 24、npm、uv を使用。リポジトリ直下から実行する。

```sh
npm ci
npm --prefix web ci
npm --prefix web exec -- playwright install chromium
npm test
npm --prefix web test
npx tsc --noEmit
npm run web:build
uv run --directory backend --frozen --extra dev pytest
```

`npm test` は DynamoDB クライアントを差し替えた Lambda テストと、Amplify のローカル構成生成を実行する。ブラウザテストは Chromium で `web/src/` を実行し、Amplify SDK をテスト用に差し替える。いずれも AWS へのデプロイや本番データへの書き込みは行わない。
