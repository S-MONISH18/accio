import {
  computeWebhookSignature,
  parseSignatureHeader,
  verifyWebhookSignature,
} from '../../src/common/utils/hmac.util';

describe('Payment Webhook HMAC Verification', () => {
  const secret = 'whsec_aiopen_r2_test';
  const rawBody = JSON.stringify({
    id: 'evt_test_1',
    type: 'payment.succeeded',
    data: { order_id: '11111111-1111-1111-1111-111111111111', amount: 250.0 },
  });

  test('accepts valid HMAC-SHA256 signature within timestamp tolerance', () => {
    const now = 1766670000;
    const sig = computeWebhookSignature(secret, now, rawBody);
    const result = verifyWebhookSignature(
      `t=${now},v1=${sig}`,
      rawBody,
      secret,
      300,
      now + 10,
    );
    expect(result.valid).toBe(true);
    expect(result.timestamp).toBe(now);
  });

  test('rejects tampered raw body even by whitespace', () => {
    const now = 1766670000;
    const sig = computeWebhookSignature(secret, now, rawBody);
    const result = verifyWebhookSignature(
      `t=${now},v1=${sig}`,
      `${rawBody} `,
      secret,
      300,
      now,
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('INVALID_SIGNATURE');
  });

  test('rejects wrong secret', () => {
    const now = 1766670000;
    const sig = computeWebhookSignature('wrong_secret', now, rawBody);
    const result = verifyWebhookSignature(
      `t=${now},v1=${sig}`,
      rawBody,
      secret,
      300,
      now,
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('INVALID_SIGNATURE');
  });

  test('rejects stale timestamps outside tolerance', () => {
    const now = 1766670000;
    const oldTs = now - 301;
    const sig = computeWebhookSignature(secret, oldTs, rawBody);
    const result = verifyWebhookSignature(
      `t=${oldTs},v1=${sig}`,
      rawBody,
      secret,
      300,
      now,
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('TIMESTAMP_OUT_OF_TOLERANCE');
  });

  test('rejects missing and malformed headers', () => {
    expect(verifyWebhookSignature(undefined, rawBody, secret).reason).toBe(
      'MISSING_HEADER',
    );
    expect(verifyWebhookSignature('invalid', rawBody, secret).reason).toBe(
      'MALFORMED_HEADER',
    );
    expect(parseSignatureHeader('t=abc,v1=1234')).toBeNull();
  });
});
