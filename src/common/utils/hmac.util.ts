import * as crypto from 'crypto';

export interface ParsedSignatureHeader {
  timestamp: number;
  signatures: string[];
}

export function parseSignatureHeader(
  header: string | undefined,
): ParsedSignatureHeader | null {
  if (!header || typeof header !== 'string') {
    return null;
  }

  const parts = header.split(',').map((p) => p.trim());
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();

    if (key === 't') {
      if (!/^\d+$/.test(value)) return null;
      timestamp = Number(value);
    } else if (key === 'v1' && value.length > 0) {
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || !Number.isSafeInteger(timestamp) || signatures.length === 0) {
    return null;
  }

  return { timestamp, signatures };
}

export function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: string | Buffer,
): string {
  const payload = Buffer.isBuffer(rawBody)
    ? Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody])
    : Buffer.from(`${timestamp}.${rawBody}`, 'utf8');

  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export interface SignatureVerificationResult {
  valid: boolean;
  reason?: 'MISSING_HEADER' | 'MALFORMED_HEADER' | 'TIMESTAMP_OUT_OF_TOLERANCE' | 'INVALID_SIGNATURE';
  timestamp?: number;
}

export function verifyWebhookSignature(
  header: string | undefined,
  rawBody: string | Buffer,
  secret: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
): SignatureVerificationResult {
  if (!header) {
    return { valid: false, reason: 'MISSING_HEADER' };
  }

  const parsed = parseSignatureHeader(header);
  if (!parsed) {
    return { valid: false, reason: 'MALFORMED_HEADER' };
  }

  if (Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) {
    return {
      valid: false,
      reason: 'TIMESTAMP_OUT_OF_TOLERANCE',
      timestamp: parsed.timestamp,
    };
  }

  const expectedHex = computeWebhookSignature(secret, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const sig of parsed.signatures) {
    if (!/^[0-9a-f]+$/.test(sig) || sig.length !== expectedHex.length) {
      continue;
    }
    const providedBuf = Buffer.from(sig, 'hex');
    if (
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return { valid: true, timestamp: parsed.timestamp };
    }
  }

  return {
    valid: false,
    reason: 'INVALID_SIGNATURE',
    timestamp: parsed.timestamp,
  };
}
