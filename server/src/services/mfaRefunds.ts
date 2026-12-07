// [MFA] 성인의 수학 인앱결제 환불/취소 처리 — 별도 리포(MathForAdults) 소유. 삭제·리팩터링 금지.
//  - 공통  : applyMfaRefund() 가 거래를 'refunded' 로 표시하고(광고 제거 권한 회수는 /entitlements 가
//            refunded_at IS NULL 인 구매만 인정하는 것으로 처리), 힌트쿠폰은 잔액에서 차감(0 미만 불가).
//  - iOS   : App Store Server Notifications V2 (routes/mathforadults.ts 의 /iap/apple-notifications)
//  - Android: Google Play Developer API voidedpurchases 를 주기적으로 조회(서비스 계정 필요)
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import { getPool } from '../config/database';
import { ANDROID_PACKAGE, MFA_PRODUCTS } from './mfaIap';

export interface RefundOutcome {
  /** 이번 호출로 새로 환불 처리됐는지(이미 처리된 건/알 수 없는 건이면 false). */
  applied: boolean;
  /** 이번에 잔액에서 실제로 회수한 힌트쿠폰 수. */
  clawedBack: number;
}

/**
 * 거래 하나를 환불 처리한다. 멱등 — 같은 거래를 여러 번 넘겨도 한 번만 반영된다.
 * [productId]를 알면(Apple) 아직 우리 DB에 없는 거래(환불 알림이 검증 요청보다 먼저 도착)도
 * 'refunded' 로 미리 기록해 둬서, 이후 같은 영수증이 들어와도 지급되지 않게 막는다.
 */
export async function applyMfaRefund(
  pool: Pool,
  platform: 'ios' | 'android',
  transactionId: string,
  productId?: string,
  reason = 'refund'
): Promise<RefundOutcome> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let row = (
      await client.query(
        `SELECT id, user_id, kind, product_id, refunded_at FROM mfa_purchases
         WHERE platform = $1 AND transaction_id = $2 FOR UPDATE`,
        [platform, transactionId]
      )
    ).rows[0];

    if (!row) {
      const product = productId ? MFA_PRODUCTS[productId] : undefined;
      if (!productId || !product) {
        await client.query('ROLLBACK');
        return { applied: false, clawedBack: 0 };
      }
      const ins = await client.query(
        `INSERT INTO mfa_purchases (user_id, platform, product_id, transaction_id, kind, verified, status, refunded_at, raw)
         VALUES (NULL,$1,$2,$3,$4,TRUE,'refunded',NOW(),$5)
         ON CONFLICT (platform, transaction_id) DO NOTHING RETURNING id`,
        [platform, productId, transactionId, product.kind, JSON.stringify({ refund: reason, early: true })]
      );
      await client.query('COMMIT');
      return { applied: ins.rows.length > 0, clawedBack: 0 };
    }

    if (row.refunded_at) {
      await client.query('ROLLBACK');
      return { applied: false, clawedBack: 0 };
    }

    await client.query(
      `UPDATE mfa_purchases SET status = 'refunded', refunded_at = NOW() WHERE id = $1`,
      [row.id]
    );

    let clawedBack = 0;
    const coupons = MFA_PRODUCTS[row.product_id]?.coupons ?? 0;
    if (row.kind === 'hint_coupons' && row.user_id && coupons > 0) {
      const cur = await client.query(
        'SELECT hint_coupon_balance FROM mfa_users WHERE id = $1 FOR UPDATE',
        [row.user_id]
      );
      if (cur.rows.length > 0) {
        const before: number = cur.rows[0].hint_coupon_balance;
        // 이미 쓴 쿠폰은 되돌릴 수 없으므로 남은 잔액 한도까지만 차감한다(음수 잔액 없음).
        clawedBack = Math.min(coupons, Math.max(before, 0));
        if (clawedBack > 0) {
          const after = before - clawedBack;
          await client.query('UPDATE mfa_users SET hint_coupon_balance = $2 WHERE id = $1', [
            row.user_id,
            after,
          ]);
          await client.query(
            `INSERT INTO mfa_coupon_log (user_id, delta, reason, balance_after, note)
             VALUES ($1, $2, 'refund', $3, $4)`,
            [row.user_id, -clawedBack, after, `환불 회수(${reason}) ${transactionId}`.slice(0, 200)]
          );
        }
      }
    }
    await client.query('COMMIT');
    return { applied: true, clawedBack };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------------- Google Play: 취소/환불(Voided Purchases) 주기 조회 ----------------

/** 서비스 계정 키(JSON 문자열). Play Console > 설정 > API 액세스에서 연결 + "재무 데이터 보기" 권한 필요. */
function serviceAccount(): { client_email: string; private_key: string; token_uri?: string } | null {
  const raw = process.env.MFA_PLAY_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    if (j.client_email && j.private_key) return j;
  } catch {
    /* 아래서 경고 */
  }
  console.warn('MFA refunds: MFA_PLAY_SERVICE_ACCOUNT_JSON 파싱 실패 — Google 환불 조회 건너뜀');
  return null;
}

async function googleAccessToken(sa: { client_email: string; private_key: string; token_uri?: string }) {
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    { iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: tokenUri, iat: now, exp: now + 3000 },
    sa.private_key,
    { algorithm: 'RS256' }
  );
  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  if (!res.ok) throw new Error(`google token ${res.status}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

/** 관리자 화면 표시용 감지 상태(서버 재시작 시 초기화되는 메모리 값). */
export const refundStatus = {
  google: {
    configured: false,
    lastRunAt: null as number | null,
    ok: null as boolean | null,
    error: '',
    seen: 0, // 마지막 조회에서 Google이 알려준 취소/환불 건수
    applied: 0, // 그중 이번에 새로 반영한 건수
  },
  apple: {
    lastAt: null as number | null,
    lastType: '',
    lastApplied: null as boolean | null,
    total: 0,
  },
};

export function recordAppleNotification(type: string, applied: boolean | null): void {
  refundStatus.apple.lastAt = Date.now();
  refundStatus.apple.lastType = type;
  refundStatus.apple.lastApplied = applied;
  refundStatus.apple.total++;
}

/** 조회를 실행하고 결과/오류를 [refundStatus]에 기록한다(주기 실행과 관리자 수동 실행 공용). */
export async function runGoogleSync(days: number): Promise<{ seen: number; applied: number }> {
  refundStatus.google.configured = !!serviceAccount();
  try {
    const r = await syncGoogleVoidedPurchases(days);
    refundStatus.google.lastRunAt = Date.now();
    refundStatus.google.ok = refundStatus.google.configured;
    refundStatus.google.error = refundStatus.google.configured ? '' : 'MFA_PLAY_SERVICE_ACCOUNT_JSON 미설정';
    refundStatus.google.seen = r.seen;
    refundStatus.google.applied = r.applied;
    return r;
  } catch (e: any) {
    refundStatus.google.lastRunAt = Date.now();
    refundStatus.google.ok = false;
    refundStatus.google.error = String(e?.message || e).slice(0, 300);
    throw e;
  }
}

/** 최근 [days]일 사이 취소/환불된 Play 거래를 조회해 반영한다. */
export async function syncGoogleVoidedPurchases(days = 7): Promise<{ seen: number; applied: number }> {
  const sa = serviceAccount();
  const pool = getPool();
  if (!sa || !pool) return { seen: 0, applied: 0 };
  const token = await googleAccessToken(sa);
  // Google은 시작 시각이 30일 이내여야 한다(경계값은 거부) → 29일로 제한.
  const startTime = Date.now() - Math.min(days, 29) * 24 * 60 * 60 * 1000;
  let applied = 0;
  let seen = 0;
  let pageToken: string | undefined;
  do {
    const url = new URL(
      `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PACKAGE}/purchases/voidedpurchases`
    );
    url.searchParams.set('startTime', String(startTime));
    url.searchParams.set('maxResults', '1000');
    if (pageToken) url.searchParams.set('token', pageToken);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`voidedpurchases ${res.status} ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as {
      voidedPurchases?: { orderId?: string; purchaseToken?: string; voidedReason?: number }[];
      tokenPagination?: { nextPageToken?: string };
    };
    for (const v of data.voidedPurchases ?? []) {
      // verifyAndroid 가 transaction_id 를 `orderId || purchaseToken` 으로 저장하므로 같은 규칙으로 찾는다.
      const txn = v.orderId || v.purchaseToken;
      if (!txn) continue;
      seen++;
      const out = await applyMfaRefund(pool, 'android', txn, undefined, `play_voided_${v.voidedReason ?? 0}`);
      if (out.applied) applied++;
    }
    pageToken = data.tokenPagination?.nextPageToken;
  } while (pageToken);
  return { seen, applied };
}

/** 서버 시작 시 한 번 호출 — 서비스 계정이 설정돼 있으면 주기적으로(기본 1시간) Play 환불을 조회한다. */
export function startMfaRefundWatcher(intervalMs = 60 * 60 * 1000): void {
  refundStatus.google.configured = !!serviceAccount();
  if (!serviceAccount()) {
    console.log('MFA refunds: MFA_PLAY_SERVICE_ACCOUNT_JSON 미설정 — Google Play 환불 자동 조회 비활성');
    return;
  }
  let first = true;
  const run = async () => {
    try {
      // 첫 실행은 API 최대 조회 기간(30일)으로 훑어 배포 이전에 이미 환불된 건까지 반영한다.
      const r = await runGoogleSync(first ? 30 : 7);
      first = false;
      if (r.applied > 0) console.log(`MFA refunds: Play 환불 ${r.applied}건 반영`);
    } catch (e) {
      console.error('MFA refunds: Play 환불 조회 실패', e);
    }
  };
  setTimeout(run, 30 * 1000);
  setInterval(run, intervalMs).unref();
}
