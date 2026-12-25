import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptAccountMail } from "@slashwho/application";
import type { AccountCredential, Repositories } from "@slashwho/database";
import { hashOperatorCredential } from "./operator-auth";
import { createAccountTokens } from "./account-tokens";
import { registrationSubjects } from "./account-email";

const at = new Date("2026-09-23T12:00:00Z");
const password = "registration-password-123456";
const key = Buffer.alloc(32, 7);

async function fixture() {
  let credential: AccountCredential = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    canonicalEmail: "person@example.com",
    email: "Person@Example.com",
    role: "user",
    active: true,
    verifiedAt: null,
    passwordChangeRequired: false,
    credentialVersion: 1,
    createdAt: at,
    updatedAt: at,
    ...(await hashOperatorCredential(password))
  };
  const mail: Array<{
    purpose: string;
    tokenDigest: string;
    encryptedMessage: string;
    expiresAt: Date;
    expectedCanonicalEmail?: string;
  }> = [];
  const changes: Array<Record<string, unknown>> = [];
  const admissions: Array<{ purpose: string; subjectHash: string }> = [];
  const repository = {
    admitRequest: async (input: { purpose: string; subjectHash: string }) => {
      admissions.push(input);
      return (
        admissions.filter(
          (value) =>
            value.purpose === input.purpose &&
            value.subjectHash === input.subjectHash
        ).length <= (input.purpose === "verify" ? 3 : 1)
      );
    },
    findAccountById: async (id: string) =>
      id === credential.id ? credential : null,
    findAccountByEmail: async (email: string) =>
      email === credential.canonicalEmail ? credential : null,
    findToken: async ({
      digest,
      purpose,
      at: time
    }: {
      digest: string;
      purpose: string;
      at: Date;
    }) =>
      mail.some(
        (item) =>
          item.tokenDigest === digest &&
          item.purpose === purpose &&
          item.expiresAt > time
      )
        ? credential
        : null,
    confirmVerification: async ({
      digest,
      passwordHash
    }: {
      digest: string;
      passwordHash: string;
    }) =>
      mail.some((item) => item.tokenDigest === digest) &&
      passwordHash === credential.passwordHash,
    completeReset: async ({ digest }: { digest: string }) =>
      mail.some((item) => item.tokenDigest === digest),
    issueEmailChange: async (input: Record<string, unknown>) => {
      changes.push(input);
      return true;
    },
    confirmEmailChange: async () => "invalid" as const
  };
  const accountMail = {
    issue: async (input: {
      purpose: string;
      tokenDigest: string;
      encryptedMessage: string;
      expiresAt: Date;
      expectedCanonicalEmail?: string;
    }) => {
      mail.push(input);
    }
  };
  const service = createAccountTokens({
    repositories: {
      accountTokens: repository,
      accountMail
    } as unknown as Repositories,
    tokenHashSecret: "h".repeat(32),
    encryptionKey: key,
    origin: "https://slashwho.example",
    from: "Accounts <accounts@example.com>"
  });
  return {
    service,
    credential,
    mail,
    admissions,
    changes,
    setAccount(change: Partial<AccountCredential>) {
      credential = { ...credential, ...change };
    }
  };
}

describe("account tokens", () => {
  it("issues an encrypted verification link that needs the registration password", async () => {
    const f = await fixture();
    await f.service.issueVerification(f.credential.id, at);
    const message = JSON.parse(
      decryptAccountMail(f.mail[0]!.encryptedMessage, key)
    );
    const token = new URL(
      message.text.match(/https:\/\/\S+/)![0]
    ).searchParams.get("token")!;
    expect(f.mail[0]!.expiresAt).toEqual(new Date(at.getTime() + 86_400_000));
    expect(f.mail[0]!.tokenDigest).not.toContain(token);
    expect(
      await f.service.confirmVerification(
        token,
        "wrong-password-1234567890",
        at
      )
    ).toBe("invalid");
    expect(await f.service.confirmVerification(token, password, at)).toEqual({
      accountId: f.credential.id,
      canonicalEmail: f.credential.canonicalEmail
    });
  });

  it("returns the same response for unknown and disabled reset addresses", async () => {
    const f = await fixture();
    await expect(
      f.service.requestReset("missing@example.com", at)
    ).resolves.toBeUndefined();
    expect(f.mail).toHaveLength(0);
    await f.service.requestReset(" PERSON@EXAMPLE.COM ", at);
    expect(f.mail[0]!.purpose).toBe("reset");
    expect(f.mail[0]!.expiresAt).toEqual(new Date(at.getTime() + 1_800_000));
    expect(f.mail[0]!.expectedCanonicalEmail).toBe("person@example.com");
  });

  it("checks reset admission before looking up an address", async () => {
    const f = await fixture();
    await f.service.requestReset("person@example.com", at);
    await f.service.requestReset("person@example.com", at);
    expect(f.mail).toHaveLength(1);
    expect(f.admissions.map((admission) => admission.purpose)).toEqual([
      "reset",
      "reset"
    ]);
  });

  it.each(["unknown", "verified", "pending"] as const)(
    "charges resend to the registration address bucket for %s addresses",
    async (state) => {
      const f = await fixture();
      if (state === "verified") f.setAccount({ verifiedAt: at });
      const address =
        state === "unknown" ? "missing@example.com" : "person@example.com";
      for (let count = 0; count < 3; count++)
        await f.service.resendVerification(address, at);
      const subject = registrationSubjects(
        new Request("https://slashwho.example"),
        address,
        "h".repeat(32)
      ).emailSubjectHash;
      expect(f.admissions).toHaveLength(3);
      expect(
        f.admissions.every(
          (entry) => entry.purpose === "verify" && entry.subjectHash === subject
        )
      ).toBe(true);
      // Registration reads the same subject count and must reject a fourth request.
      expect(
        f.admissions.filter((entry) => entry.subjectHash === subject)
      ).toHaveLength(3);
    }
  );
});

it("uses a stable secret-derived subject for canonical email-change destinations", async () => {
  const f = await fixture();
  f.setAccount({ verifiedAt: at });
  await f.service.requestEmailChange(
    { accountId: f.credential.id, sessionId: "session" },
    password,
    " TARGET@EXAMPLE.COM ",
    at
  );
  await f.service.requestEmailChange(
    { accountId: f.credential.id, sessionId: "session" },
    password,
    "target@example.com",
    at
  );
  expect(f.changes).toHaveLength(2);
  expect(f.changes[0]).toMatchObject({
    accountId: f.credential.id,
    sessionId: "session"
  });
  expect(f.changes[0]!.destinationSubjectHash).toMatch(/^[a-f0-9]{64}$/);
  expect(f.changes[0]!.destinationSubjectHash).toBe(
    f.changes[1]!.destinationSubjectHash
  );
  expect(f.changes[0]!.canonicalEmail).toBe("target@example.com");
  expect(f.changes[0]!.destinationSubjectHash).toBe(
    createHmac("sha256", "h".repeat(32))
      .update("account-email-change\0target@example.com")
      .digest("hex")
  );
});
