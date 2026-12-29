# TestFlight 内部テスト（s1）準備手順

このドキュメントは Cloud Agent がリポジトリ側の準備を終え、Mac mini 上の Xcode 操作と本番 DB への SQL 実行を実施者（アカウント所有者）が行うための手順書である。

## 設計理由（要約）

- **Paywall スキップは DB 行で行う**: バックエンドは変更しない。`subscriptions` にテスター1 / テスター2 の 2 行を `status='trialing'`, `tier='mini'`, `storage_limit_bytes=214748364800`、明示的な `trial_end` で入れる。既存ゲート `backend/src/middleware/requireSubscription.ts`（L15–54）と `BillingService.hasValidSubscription`（`backend/src/services/BillingService.ts` L285–314）をそのまま使う。行が無い第三者は 403 のまま。クォータ・レート制限は緩めない。
- **ログインは Google / LINE のみ**: Sign in with Apple と APNs は s1 範囲外。`.entitlements` は作らない。
- **本番 API**: `https://glacier-photo-vault.onrender.com`（`APIClient.swift` 既定値および Info.plist `APIBaseURL`）。`render.yaml` は触らない。
- **Bundle ID**: `com.koichi1115.vaultbox`（App Store Connect のアプリ作成もこの値）。
- **DEVELOPMENT_TEAM**: `P23AH46U77`（`project.pbxproj` に設定済み）。

## プレースホルダ（実施者（アカウント所有者）が置換）

| プレースホルダ | 用途 |
|---|---|
| `<TESTER1_USER_ID>` | テスター1 の `users.id`（例: `google_...` / `line_...`） |
| `<TESTER2_USER_ID>` | テスター2 の `users.id`（同上） |
| `<S1_TRIAL_END>` | トライアル終了の Unix **ミリ秒**。例（JST 2027-03-31 23:59）: `(EXTRACT(EPOCH FROM TIMESTAMPTZ '2027-03-31 23:59:00+09') * 1000)::BIGINT`。**秒で入れると `now > trial_end` で期限切れ扱いになり 403 になる。** |

## 本番 DB: サブスク行の投入（実施者（アカウント所有者）が実行）

### 1. users の確認

```sql
SELECT id, email, name, provider, provider_id, created_at
FROM users
ORDER BY created_at DESC;
```

対象 2 名（テスター1 / テスター2）の `id` を控え、`<TESTER1_USER_ID>` / `<TESTER2_USER_ID>` に使う。

### 1b. INSERT 前の控え

```sql
SELECT * FROM subscriptions
WHERE user_id IN ('<TESTER1_USER_ID>', '<TESTER2_USER_ID>');
```

結果を保存する。既存行がある場合の巻き戻しは DELETE ではなく、控えた値での UPDATE（または `status` 変更で無効化）を使う。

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
    '<TESTER1_USER_ID>',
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
    '<TESTER2_USER_ID>',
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

**trialing 判定は `trial_end` のみ**: `BillingService.hasValidSubscription`（L299–306）は `status === 'trialing'` のとき `trialEnd` だけを見て有効／期限切れを決める。`current_period_end` は参照しない。`GET /api/billing/subscription`（`billingRoutes.ts` L92–118）はレスポンスに `currentPeriodEnd` を含めるが、`isValid` は同 `hasValidSubscription` の結果である。そのため本 INSERT に `current_period_*` は入れない。

### 3. 投入確認

```sql
SELECT user_id, status, tier, storage_limit_bytes, trial_end
FROM subscriptions
WHERE user_id IN ('<TESTER1_USER_ID>', '<TESTER2_USER_ID>');
```

2 行とも `trial_end` が非 NULL であることを確認する。

### 4. 巻き戻し／期限後・s2 移行時の運用

#### 復元経路についての注意（F-02）

`POST /api/photos/:photoId/restore`（`backend/src/routes/photoRoutes.ts` L154–157）は `requireSubscription` を通らない（`authenticateJWT` と所有者チェックのみ）。続く `authorizeRestore`（`backend/src/services/BillingService.ts` L323–370）も `status` / `trial_end` を見ず、`chargeJpy === 0` のときは `allowed: true` を返す。そのため **s1 期限（`<S1_TRIAL_END>`）経過後も、本人の写真の Bulk 復元が月間無料枠（契約容量の 5%、mini なら約 10GB）内であれば通る**。

また **`trial_end` を過去にするだけでは `status` が `trialing` のままなので、上記の復元経路は止まらない**（アップロード等の `requireSubscription` ゲートには効くが、restore には効かない）。

#### 運用（選択肢 a）

**期限（`<S1_TRIAL_END>`）経過後、または s2 移行時に、実施者（アカウント所有者）が対象 2 行を無効化・削除する。**

- **この SQL で新規作成した行**: DELETE で削除する。
- **INSERT 前から行が存在していた場合**: DELETE せず、手順 1b で控えた元の値へ UPDATE する。または `status` 変更で無効化する。

```sql
-- 新規作成行のみ削除する場合の例
DELETE FROM subscriptions
WHERE user_id IN ('<TESTER1_USER_ID>', '<TESTER2_USER_ID>')
  AND status = 'trialing'
  AND tier = 'mini';
```

（本番で既に `active` だった行は手順 2 の `WHERE subscriptions.status <> 'active'` により更新されていない。既存の非 active 行を上書きした場合は DELETE せず控えた値で戻す。）

## 注意事項

- **users.email UNIQUE**（`backend/src/db/index.ts` L54）: 1 人 1 プロバイダ。同じメールで Google と LINE を両方作ると衝突する。
- **LINE メール空文字**（`backend/src/config/passport.ts` L89）: email が取れない場合 `''` が入る。UNIQUE のため空文字は 1 行しか持てない。
- **authLimiter**: 15 分あたり 10 回（`backend/src/index.ts` L95–101）。ログイン試行の連打に注意。
- クォータ（`uploadRoutes.ts` L27–36, L54–66）とレート制限（`index.ts` L84–112）は変更しない。

## Mac mini 手順（実施者（アカウント所有者）が実行。Cloud Agent は実行しない）

1. App Store Connect でアプリを作成する。**Bundle ID = `com.koichi1115.vaultbox`**。`DEVELOPMENT_TEAM` は `P23AH46U77` 設定済み。
2. ビルド検証:

```bash
cd ios/GlacierPhotoVault
xcodebuild -list -project GlacierPhotoVault.xcodeproj
xcodebuild -project GlacierPhotoVault.xcodeproj -scheme GlacierPhotoVault -configuration Debug \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build 2>&1 | tee build-sim.log | grep -E "error:|warning: unre|BUILD"
xcodebuild -project GlacierPhotoVault.xcodeproj -scheme GlacierPhotoVault -configuration Release \
  -destination 'generic/platform=iOS' -archivePath build/GlacierPhotoVault.xcarchive \
  -allowProvisioningUpdates archive 2>&1 | tee archive.log | grep -E "error:|ARCHIVE"
```

3. アップロードは Xcode Organizer → Distribute App → **TestFlight Internal Only** を推奨。
4. ビルドログに `error:` が出たらログを Cloud Agent に貼り、修正 → 再依頼を error 0 まで繰り返す。
5. Xcode の「Update to recommended settings」が出ても pbxproj を勝手にコミットせず、差分内容を報告する。

## Photo モデル突き合わせ（s1 準備時）

- サーバー: `GlacierPhotoService.recordDirectUpload` / `mapRowToPhoto`（`backend/src/services/GlacierPhotoService.ts`）
- クライアント: `Models.swift` の `Photo`（L41–70）
- サーバーが返さない / undefined になり得るのは `glacierArchiveId`・`restoredUntil`・`thumbnailUrl`・`title`・`description`。いずれも iOS 側は既に Optional。`tags` は常に配列で返る。**非 Optional の欠落は無し → Models.swift 変更なし。**

## 検証コマンド（Cloud Agent サンドボックスで実施）

PR 本文に出力を貼る。Mac mini の `xcodebuild` は含めない。

```bash
# Info.plist / PrivacyInfo
python3 -c "import plistlib; plistlib.load(open('ios/GlacierPhotoVault/GlacierPhotoVault/Info.plist','rb')); print('ok')"
python3 -c "import plistlib; plistlib.load(open('ios/GlacierPhotoVault/GlacierPhotoVault/PrivacyInfo.xcprivacy','rb')); print('ok')"

# AppIcon Contents.json
python3 -m json.tool ios/GlacierPhotoVault/GlacierPhotoVault/Assets.xcassets/AppIcon.appiconset/Contents.json

# PNG IHDR（期待: 1024 1024 8 2）
python3 -c "import struct;d=open('ios/GlacierPhotoVault/GlacierPhotoVault/Assets.xcassets/AppIcon.appiconset/AppIcon.png','rb').read();w,h,bd,ct=struct.unpack('>IIBB',d[16:26]);print(w,h,bd,ct)"

# 禁止文字列（期待: 空）
grep -n "UNUserNotificationCenter\|SignInWithAppleButton\|requestPushAuthorization\|armv7\|com.example\|ASPresentationAnchor()" -r ios/

# Bundle ID（期待: 2 行とも com.koichi1115.vaultbox）
grep -n "PRODUCT_BUNDLE_IDENTIFIER" ios/GlacierPhotoVault/GlacierPhotoVault.xcodeproj/project.pbxproj

# Resources phase（期待: Assets.xcassets と PrivacyInfo.xcprivacy）
grep -n "PBXResourcesBuildPhase" -A 8 ios/GlacierPhotoVault/GlacierPhotoVault.xcodeproj/project.pbxproj

# バックエンド差分なし
git diff --stat main -- backend/

# 既存 Vitest
cd backend && npm test

# 本番公開確認（各 1 回のみ）
curl -sS -o /dev/null -w '%{http_code}\n' https://glacier-photo-vault.onrender.com/health
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://glacier-photo-vault.onrender.com/api/uploads/init \
  -H 'Content-Type: application/json' \
  -d '{"fileName":"x.jpg","size":1,"mimeType":"image/jpeg"}'
```

追加確認（PrivacyInfo / Team）:

```bash
python3 -c "import plistlib; plistlib.load(open('ios/GlacierPhotoVault/GlacierPhotoVault/PrivacyInfo.xcprivacy','rb')); print('ok')"
grep -n "DDA9.1" -r ios/          # 期待: 空
grep -n "3B52.1" ios/GlacierPhotoVault/GlacierPhotoVault/PrivacyInfo.xcprivacy  # 期待: 1 件
grep -n "DEVELOPMENT_TEAM" ios/GlacierPhotoVault/GlacierPhotoVault.xcodeproj/project.pbxproj  # 期待: 2 行とも P23AH46U77
# TEAM_ID プレースホルダ（山括弧付き）が pbxproj / 本 docs に残っていないこと
```

## 実機検証（実施者（アカウント所有者））

順序どおり実施する。

1. **挿入前にログイン** → Paywall で「プラン情報を取得できませんでした」等で停止することを確認（サブスク行が無い状態）。
2. **SQL 実行**（手順 1 → 1b → 2 → 3）。手順 3 の SELECT で 2 行とも `trial_end` が非 NULL であることを確認。
3. **アプリ再起動** → VaultView に入れること。
4. **写真 1 枚アップロード**: `/api/uploads/init` 200 → S3 PUT 2xx → `/api/uploads/complete` 201。
5. **一覧に表示**されること。
6. **allowlist 外アカウント**は Paywall のまま（行が無い第三者は 403）。
7. **無認証** `curl` `POST /api/uploads/init` が **401** のまま。
