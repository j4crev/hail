import { expect, it } from "vitest";
import { createSignupBackup, encodeBase64Url, verifySignupBackup, signSignupGenesis } from "./signup-recovery.js";
import { openPending, pendingKey, sealPending, setupToken, type PendingSignup } from "./signup.js";
import { makeRecoveryPackage, openRecoveryPackage } from "./signup-package.js";
import { decodeBase64Url } from "@racrproto/codec/base64url";
import { unlockUserVault } from "../../../server/test/client-support/vault.js";
import { assureValidSig, didForCreateOp } from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import type { PublicOnboardingPreparation } from "@racrproto/client-support/provider-contracts";

it("verifies the actual saved signup backup and remains compatible with racr", async () => {
  const generated = await createSignupBackup();
  try {
    const text = JSON.stringify(generated.vault), secret = encodeBase64Url(generated.recoverySecret);
    await verifySignupBackup(text, secret, generated.vault);
    const restored = await unlockUserVault(JSON.parse(text), generated.recoverySecret);
    expect(restored.vault.recovery.publicDidKey).toBe(generated.vault.recovery.publicDidKey);
    await expect(verifySignupBackup(text, "A".repeat(43), generated.vault)).rejects.toThrow();
    await expect(verifySignupBackup(text, secret + "A", generated.vault)).rejects.toThrow();
    await expect(verifySignupBackup(" ".repeat(16_385), secret, generated.vault)).rejects.toThrow();
    await expect(verifySignupBackup(JSON.stringify({ ...generated.vault, token: "unexpected" }), secret, generated.vault))
      .rejects.toThrow("representation");
    await expect(verifySignupBackup(JSON.stringify({ ...generated.vault, did: `did:plc:${"a".repeat(24)}` }), secret, generated.vault))
      .rejects.toThrow("different signup");
    const changed = structuredClone(generated.vault);
    changed.recovery.ciphertext = "AA";
    await expect(verifySignupBackup(JSON.stringify(changed), secret, generated.vault)).rejects.toThrow();
    const other = await createSignupBackup();
    try { await expect(verifySignupBackup(JSON.stringify(other.vault), secret, generated.vault)).rejects.toThrow("different signup"); }
    finally { other.recoverySecret.fill(0); }
  } finally { generated.recoverySecret.fill(0); }
});

it("signs exactly reviewed managed genesis with official PLC-compatible DID, CID and signature", async () => {
  const [owner, provider, messaging] = await Promise.all([createSignupBackup(), createSignupBackup(), createSignupBackup()]);
  try {
    const expected = { provider: "https://provider.example", address: "alice@provider.example",
      monitorOrigin: "https://monitor.example", monitorKey: messaging.vault.identity.publicDidKey };
    const prepared: PublicOnboardingPreparation = {
      accountId: "12345678-1234-1234-1234-123456789abc", address: expected.address,
      userRecoveryKey: owner.vault.recovery.publicDidKey, userIdentityKey: provider.vault.identity.publicDidKey,
      providerRotationKey: provider.vault.recovery.publicDidKey, providerMessagingKey: messaging.vault.identity.publicDidKey,
      sourceServiceBase: `${expected.provider}/hail`, custodyProfile: "managed", managedProfileVersion: "hail-managed-custody-v1",
      monitorOrigin: expected.monitorOrigin, monitorPublicKey: expected.monitorKey, monitorAssurance: "reduced-assurance-alpha-v1",
    };
    const customExpected={...expected,address:"alice@j4crev.com",addressAuthorization:"haild_"+"A".repeat(43)};
    const customPrepared={...prepared,address:customExpected.address};
    expect((await signSignupGenesis(owner.vault,owner.recoverySecret,customPrepared,customExpected)).did).toMatch(/^did:plc:/);
    await expect(signSignupGenesis(owner.vault,owner.recoverySecret,customPrepared,{...customExpected,addressAuthorization:undefined})).rejects.toThrow();
    await expect(signSignupGenesis(owner.vault,owner.recoverySecret,{...customPrepared,address:"bob@j4crev.com"},customExpected)).rejects.toThrow();
    const signed = await signSignupGenesis(owner.vault, owner.recoverySecret, prepared, expected);
    expect(await assureValidSig([owner.vault.recovery.publicDidKey], signed.operation)).toBe(owner.vault.recovery.publicDidKey);
    expect(await didForCreateOp(signed.operation)).toBe(signed.did);
    expect((await cidForCbor(signed.operation)).toString()).toBe(signed.cid);
    const cli = await unlockUserVault(structuredClone(owner.vault), owner.recoverySecret);
    const { sig, ...unsigned } = signed.operation;
    expect(await cli.signManagedGenesis(unsigned)).toEqual({ operation: signed.operation, did: signed.did });
    expect(owner.vault.did).toBeNull(); // Caller must durably retain the result before submission.
    for (const changed of [
      { sourceServiceBase: "https://attacker.example/hail" }, { address: "bob@provider.example" },
      { userRecoveryKey: provider.vault.recovery.publicDidKey }, { custodyProfile: "owner-controlled" },
      { monitorAssurance: "independent" }, { monitorPublicKey: provider.vault.identity.publicDidKey },
      { userIdentityKey: owner.vault.identity.publicDidKey }, { providerMessagingKey: provider.vault.identity.publicDidKey },
      { providerRotationKey: provider.vault.identity.publicDidKey },
    ]) await expect(signSignupGenesis(owner.vault, owner.recoverySecret, { ...prepared, ...changed } as PublicOnboardingPreparation, expected))
      .rejects.toThrow();
    await expect(signSignupGenesis({ ...owner.vault, did: signed.did }, owner.recoverySecret, prepared, expected)).rejects.toThrow("Bound vault");
  } finally { for (const generated of [owner, provider, messaging]) generated.recoverySecret.fill(0); }
});

it("accepts split-origin native addressDomain in signSignupGenesis, rejects unauthorized domains, and completes saved pending state", async () => {
  const [owner, provider, messaging] = await Promise.all([createSignupBackup(), createSignupBackup(), createSignupBackup()]);
  try {
    const policy = {
      provider: "https://svr.haili.app",
      addressDomain: "haili.app",
      monitorOrigin: "https://plcmonitor.us",
      monitorKey: messaging.vault.identity.publicDidKey,
    };
    const basePrepared: PublicOnboardingPreparation = {
      accountId: "12345678-1234-1234-1234-123456789abc",
      address: "alice@haili.app",
      userRecoveryKey: owner.vault.recovery.publicDidKey,
      userIdentityKey: provider.vault.identity.publicDidKey,
      providerRotationKey: provider.vault.recovery.publicDidKey,
      providerMessagingKey: messaging.vault.identity.publicDidKey,
      sourceServiceBase: `${policy.provider}/hail`,
      custodyProfile: "managed",
      managedProfileVersion: "hail-managed-custody-v1",
      monitorOrigin: policy.monitorOrigin,
      monitorPublicKey: policy.monitorKey,
      monitorAssurance: "reduced-assurance-alpha-v1",
    };

    const signed = await signSignupGenesis(owner.vault, owner.recoverySecret, basePrepared, { ...policy, address: "alice@haili.app" });
    expect(await assureValidSig([owner.vault.recovery.publicDidKey], signed.operation)).toBe(owner.vault.recovery.publicDidKey);
    expect(await didForCreateOp(signed.operation)).toBe(signed.did);
    expect((await cidForCbor(signed.operation)).toString()).toBe(signed.cid);
    expect(signed.operation.services.hail.endpoint).toBe("https://svr.haili.app/hail");

    // Reject API host without custom authorization, unauthorized third-party domain, and native domain with authorization.
    await expect(signSignupGenesis(owner.vault, owner.recoverySecret, { ...basePrepared, address: "alice@svr.haili.app" },
      { ...policy, address: "alice@svr.haili.app" })).rejects.toThrow();
    await expect(signSignupGenesis(owner.vault, owner.recoverySecret, { ...basePrepared, address: "alice@other.example" },
      { ...policy, address: "alice@other.example" })).rejects.toThrow();
    await expect(signSignupGenesis(owner.vault, owner.recoverySecret, basePrepared,
      { ...policy, address: "alice@haili.app", addressAuthorization: "haild_" + "A".repeat(43) })).rejects.toThrow();

    // Custom domain with exact-address authorization still succeeds on a split-origin provider.
    const customSigned = await signSignupGenesis(owner.vault, owner.recoverySecret, { ...basePrepared, address: "alice@j4crev.com" },
      { ...policy, address: "alice@j4crev.com", addressAuthorization: "haild_" + "A".repeat(43) });
    expect(customSigned.did).toMatch(/^did:plc:/);

    // Resuming unsigned half-finished localStorage state signs and packages the original setup without starting over.
    const secret = encodeBase64Url(owner.recoverySecret), key = await pendingKey(secret);
    const saved: PendingSignup = {
      type: "hail.pending-signup", version: 2, policy, signupId: crypto.randomUUID(),
      address: "alice@haili.app", email: "alice@example.net", token: setupToken(), enrollmentToken: setupToken(),
      invitation: "", vault: owner.vault, operation: null, did: null,
    };
    const sealed = await sealPending(saved, key);
    const reopened = await openPending(sealed, key, policy);
    const raw = decodeBase64Url(secret, 32);
    try {
      const resumedSigned = await signSignupGenesis(reopened.vault, raw, basePrepared,
        { ...policy, address: reopened.address, addressAuthorization: reopened.addressAuthorization });
      const completed: PendingSignup = { ...reopened, operation: resumedSigned.operation, did: resumedSigned.did };
      const packaged = await makeRecoveryPackage(completed, key);
      expect((await openRecoveryPackage(packaged, secret, policy, completed)).pending).toEqual(completed);
    } finally { raw.fill(0); }
  } finally { for (const generated of [owner, provider, messaging]) generated.recoverySecret.fill(0); }
});
