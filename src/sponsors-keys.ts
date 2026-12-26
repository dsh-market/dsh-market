/**
 * Built-in Ed25519 public keys for verifying signed dynamic sponsor payloads
 * (Spec v1.0 §4.2, §4.3, §4.4).
 *
 * Production keys:
 * - k1: signing private key stored in GitHub Actions protected environment
 *   `sponsors-release` (never in repo).
 * - k2: offline backup key for rotation/recovery (never in repo).
 *
 * If a test or custom keyring only contains non-PEM placeholder sentinels,
 * `hasRealSponsorPublicKeys()` returns false so the remote loader safely skips
 * outbound fetches and the verifier safely rejects signatures without ever
 * impacting the main market.
 */

const PEM_PUBLIC_KEY_RE = /-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----/u

export const DEFAULT_SPONSOR_PUBLIC_KEYS: Readonly<Record<string, string>> = Object.freeze({
  k1: [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAPfIZsx3CN6EVKm5hGaByX9YynHkOQV93qKFz7YwM0vo=',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
  k2: [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAXs16IdYRMtZr8oxpwBToX1JqvFIbKX8q2o6l1p9+OQY=',
    '-----END PUBLIC KEY-----',
  ].join('\n'),
})

let testOverrideKeys: Readonly<Record<string, string>> | null = null

/** True when `pem` looks like a real SPKI PEM public key rather than a placeholder sentinel. */
export function isRealPublicKeyPem(pem: string | undefined): boolean {
  return typeof pem === 'string' && PEM_PUBLIC_KEY_RE.test(pem)
}

/** Active keyring (defaults to built-in keys; overridable in unit tests). */
export function getSponsorPublicKeys(): Readonly<Record<string, string>> {
  return testOverrideKeys ?? DEFAULT_SPONSOR_PUBLIC_KEYS
}

/** True if at least one non-placeholder public key is configured in `keyring`. */
export function hasRealSponsorPublicKeys(
  keyring: Readonly<Record<string, string>> = getSponsorPublicKeys(),
): boolean {
  return Object.values(keyring).some(isRealPublicKeyPem)
}

/** Test hook to inject ephemeral Ed25519 public keys (pass `null` to restore defaults). */
export function setSponsorPublicKeysForTests(keys: Readonly<Record<string, string>> | null): void {
  testOverrideKeys = keys === null ? null : Object.freeze({ ...keys })
}
