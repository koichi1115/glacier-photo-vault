# TestFlight 内部テスト（s1）準備手順

このドキュメントは Cloud Agent がリポジトリ側の準備を終え、Mac mini 上の Xcode 操作と本番 DB への SQL 実行を koichi が行うための手順書である。

## 設計理由（要約）

- **Paywall スキップは DB 行で行う**: バックエンドは変更しない。`subscriptions` に koichi / 茜の 2 行を `status='trialing'`, `tier='mini'`, `storage_limit_bytes=214748364800`、明示的な `trial_end` で入れる。既存ゲート `backend/src/middleware/requireSubscription.ts`（L15–54）と `BillingService.hasValidSubscription`（`backend/src/services/BillingService.ts` L285–314）をそのまま使う。行が無い第三者は 403 のまま。クォータ・レート制限は緩めない。
- **ログインは Google / LINE のみ**: Sign in with Apple と APNs は s1 範囲外。`.entitlements` は作らない。
- **本番 API**: `https://glacier-photo-vault.onrender.com`（`APIClient.swift` 既定値および Info.plist `APIBaseURL`）。`render.yaml` は触らない。
- **Bundle ID**: `com.koichi1115.vaultbox`（App Store Connect のアプリ作成もこの値）。

## プレースホルダ（koichi が置換）

| プレースホルダ | 用途 |
|---|---|
| `<TEAM_ID>` | Xcode `DEVELOPMENT_TEAM`（`project.pbxproj`） |
| `<KOICHI_USER_ID>` | `users.id`（例: `google_...` / `line_...`） |
| `<AKANE_USER_ID>` | 同上 |
| `<S1_TRIAL_END>` | トライアル終了の Unix ms（例: 数週間後） |

## 本番 DB: サブスク行の投入（koichi が実行）

### 1. users の確認

```sql
SELECT id, email, name, provider, provider_id, created_at
FROM users
ORDER BY created_at DESC;
```

対象 2 名の `id` を控え、`<KOICHI_USER_ID>` / `<AKANE_USER_ID>` に使う。

### 2. INSERT（active 行は上書きしない）

```sql
INSERT INTO subscriptions (
  user_id,
  status,
  platform,
  tier,
  storage_limit_bytes,
  trial_start,
  trial_end,
  created_at,
  updated_at
) VALUES
  (
    '<KOICHI_USER_ID>',
    'trialing',
    'stripe',
    'mini',
    214748364800,
    (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
    <S1_TRIAL_END>,
    (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
    (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
  ),
  (
    '<AKANE_USER_ID>',
    'trialing',
    'stripe',
    'mini',
    214748364800,
    (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
    <S1_TRIAL_END>,
    (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
    (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
  )
ON CONFLICT (user_id) DO UPDATE SET
  status = EXCLUDED.status,
  platform = EXCLUDED.platform,
  tier = EXCLUDED.tier,
  storage_limit_bytes = EXCLUDED.storage_limit_bytes,
  trial_start = COALESCE(subscriptions.trial_start, EXCLUDED.trial_start),
  trial_end = EXCLUDED.trial_end,
  updated_at = EXCLUDED.updated_at
WHERE subscriptions.status <> 'active';
```

### 3. 投入確認

```sql
SELECT user_id, status, tier, storage_limit_bytes, trial_end
FROM subscriptions
WHERE user_id IN ('<KOICHI_USER_ID>', '<AKANE_USER_ID>');
```

### 4. 巻き戻し

```sql
DELETE FROM subscriptions
WHERE user_id IN ('<KOICHI_USER_ID>', '<AKANE_USER_ID>')
  AND status = 'trialing'
  AND tier = 'mini';
```

（本番で既に `active` だった行は手順 2 の `WHERE` により更新されていない。）

## 注意事項

- **users.email UNIQUE**（`backend/src/db/index.ts` L54）: 1 人 1 プロバイダ。同じメールで Google と LINE を両方作ると衝突する。
- **LINE メール空文字**（`backend/src/config/passport.ts` L89）: email が取れない場合 `''` が入る。UNIQUE のため空文字は 1 行しか持てない。
- **authLimiter**: 15 分あたり 10 回（`backend/src/index.ts` L95–101）。ログイン試行の連打に注意。
- クォータ（`uploadRoutes.ts` L27–36, L54–66）とレート制限（`index.ts` L84–112）は変更しない。

## Mac mini 手順（koichi が実行。Cloud Agent は実行しない）

1. `project.pbxproj` の `<TEAM_ID>` を実 Team ID に置換する。
2. App Store Connect でアプリを作成する。**Bundle ID = `com.koichi1115.vaultbox`**。
3. ビルド検証:

```bash
cd ios/GlacierPhotoVault
xcodebuild -list -project GlacierPhotoVault.xcodeproj
xcodebuild -project GlacierPhotoVault.xcodeproj -scheme GlacierPhotoVault -configuration Debug \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build 2>&1 | tee build-sim.log | grep -E "error:|warning: unre|BUILD"
xcodebuild -project GlacierPhotoVault.xcodeproj -scheme GlacierPhotoVault -configuration Release \
  -destination 'generic/platform=iOS' -archivePath build/GlacierPhotoVault.xcarchive \
  -allowProvisioningUpdates archive 2>&1 | tee archive.log | grep -E "error:|ARCHIVE"
```

4. アップロードは Xcode Organizer → Distribute App → **TestFlight Internal Only** を推奨。
5. ビルドログに `error:` が出たらログを Cloud Agent に貼り、修正 → 再依頼を error 0 まで繰り返す。
6. Xcode の「Update to recommended settings」が出ても pbxproj を勝手にコミットせず、差分内容を報告する。

## Photo モデル突き合わせ（s1 準備時）

- サーバー: `GlacierPhotoService.recordDirectUpload` / `mapRowToPhoto`（`backend/src/services/GlacierPhotoService.ts`）
- クライアント: `Models.swift` の `Photo`（L41–70）
- サーバーが返さない / undefined になり得るのは `glacierArchiveId`・`restoredUntil`・`thumbnailUrl`・`title`・`description`。いずれも iOS 側は既に Optional。`tags` は常に配列で返る。**非 Optional の欠落は無し → Models.swift 変更なし。**

## 検証コマンド（Cloud Agent サンドボックスで実施）

PR 本文に出力を貼る。Mac mini の `xcodebuild` は含めない。
