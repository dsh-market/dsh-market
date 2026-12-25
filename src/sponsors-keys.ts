/**
 * Built-in Ed25519 public keys for verifying signed dynamic sponsor payloads
 * (Spec v1.0 §4.2, §4.3, §4.4).
 *
 * Production keys are provisioned separately (k1 in GitHub Actions protected
 * environment `sponsors-release`, k2 offline). Until real SPKI PEM public keys
 * replace the placeholders below, `hasRealSponsorPublicKeys()` returns false
 * so the remote loader safely skips outbound fetches and the verifier safely
 * rejects signatures without ever impacting the main market.
 */

const PEM_PUBLIC_KEY_RE = /-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----/u

export const DEFAULT_SPONSOR_PUBLIC_KEYS: Readonly<Record<string, string>> = Object.freeze({
  k1: 'PLACEHOLDER_SPONSORS_ED25519_PUBLIC_KEY_K1',
  k2: 'PLACEHOLDER_SPONSORS_ED25519_PUBLIC_KEY_K2',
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
