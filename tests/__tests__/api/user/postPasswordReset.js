import request from "supertest";
import app from "../../../../app/app.js";
import otpTokens from "../../../testData/otpTestData.js";
import { log } from "../../../testConfig.js";
import AccountStatus from "../../../../app/models/enums/accountStatus.js";
import User from "../../../../app/models/dbModels/user.js";
import OTPModel from "../../../../app/models/dbModels/otp.js";
import OTPToken from "../../../../app/auth/opt.js";
import MockConnection from "../../../util/mockConnection.js";
import { ResendEmail } from "../../../../app/services/email/emailService.js";
import { executeReset, injectMockConnection, closeMockConnection } from "../../../util/util.js";

const showLog = __filename
  .replace(".js", "")
  .split(/[/\\]/)
  .splice(__filename.split(/[/\\]/).lastIndexOf("__tests__") + 1)
  .reduce((acc, key) => acc && acc[key], log);
beforeEach(injectMockConnection);
beforeEach(executeReset);
// Replaces the Resend call so tests never send real emails.
beforeEach(() => jest.spyOn(ResendEmail, "sendEmailWithTemplate").mockResolvedValue({ id: "test" }));
afterEach(() => jest.restoreAllMocks());
afterAll(closeMockConnection);

const sameResponse = { message: "If an account exists for this email, a reset link was sent." };
const invalidLink = "This reset link is invalid or has expired.";
const newPassword = "NewPassword1";

/**
 * Changes a seeded user before a request runs. Opens the test
 * database first, since no request has opened it yet.
 */
const updateUser = async (email, update) => {
  await MockConnection.open();
  await User.updateOne({ email: email }, update);
};

/**
 * Requests a reset link for the email and returns the raw token from it.
 */
const requestResetToken = async (email) => {
  await request(app).post("/user/forgot-password").send({ email: email });
  const calls = ResendEmail.sendEmailWithTemplate.mock.calls;
  return calls[calls.length - 1][0].variables.url.split("token=")[1];
};

const login = (email, password) => request(app).post("/user/login").send({ email: email, password: password });

describe("Request Password Reset Tests", () => {
  test("should email a reset link to an approved user", async () => {
    const response = await request(app).post("/user/forgot-password").send({ email: "ethan@ethan.com" });

    showLog && console.log(response.body);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(sameResponse);
    const sentEmail = ResendEmail.sendEmailWithTemplate.mock.calls[0][0];
    expect(sentEmail.to).toEqual(["ethan@ethan.com"]);
    expect(sentEmail.type).toBe("reset_password");
    expect(sentEmail.variables.url).toMatch(/\/reset-password\?token=[0-9a-f]{64}$/);
  });

  test("should normalize the email before looking up the account", async () => {
    const response = await request(app).post("/user/forgot-password").send({ email: "  Ethan@Ethan.com " });

    showLog && console.log(response.body);
    expect(response.status).toBe(200);
    expect(ResendEmail.sendEmailWithTemplate.mock.calls[0][0].to).toEqual(["ethan@ethan.com"]);
  });

  test("should store only the hash of the token, expiring in an hour", async () => {
    const token = await requestResetToken("ethan@ethan.com");
    const record = await OTPModel.findOne({ email: "ethan@ethan.com", purpose: "reset_password" });

    expect(record.token).toBe(OTPToken.hash(token));
    const minutesLeft = (record.expiresAt - Date.now()) / 60000;
    expect(minutesLeft).toBeGreaterThan(55);
    expect(minutesLeft).toBeLessThanOrEqual(60);
  });

  test("should give the same response without emailing an unknown address", async () => {
    const response = await request(app).post("/user/forgot-password").send({ email: "nobody@northeastern.edu" });

    showLog && console.log(response.body);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(sameResponse);
    expect(ResendEmail.sendEmailWithTemplate).not.toHaveBeenCalled();
  });

  test("should not email a user who is not approved", async () => {
    await updateUser("ethan@ethan.com", { status: AccountStatus.Deactivated.toString() });
    const response = await request(app).post("/user/forgot-password").send({ email: "ethan@ethan.com" });

    expect(response.status).toBe(200);
    expect(response.body).toEqual(sameResponse);
    expect(ResendEmail.sendEmailWithTemplate).not.toHaveBeenCalled();
  });

  test("should not email an author who has not signed up", async () => {
    await updateUser("ethan@ethan.com", { $unset: { password: "" } });
    const response = await request(app).post("/user/forgot-password").send({ email: "ethan@ethan.com" });

    expect(response.status).toBe(200);
    expect(ResendEmail.sendEmailWithTemplate).not.toHaveBeenCalled();
  });

  test("should reject a malformed email", async () => {
    const response = await request(app).post("/user/forgot-password").send({ email: "not-an-email" });

    showLog && console.log(response.body);
    expect(response.status).toBe(400);
    expect(ResendEmail.sendEmailWithTemplate).not.toHaveBeenCalled();
  });
});

describe("Reset Password Tests", () => {
  test("should set a new password from the emailed link", async () => {
    const token = await requestResetToken("ethan@ethan.com");
    const response = await request(app).post("/user/reset-password").send({ token: token, newPassword: newPassword });

    showLog && console.log(response.body);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ message: "Password reset." });
    expect((await login("ethan@ethan.com", newPassword)).status).toBe(200);
    expect((await login("ethan@ethan.com", "123")).status).toBe(400);
  });

  test("should store the new password hashed", async () => {
    const token = await requestResetToken("ethan@ethan.com");
    await request(app).post("/user/reset-password").send({ token: token, newPassword: newPassword });
    const user = await User.findOne({ email: "ethan@ethan.com" });

    expect(user.password).not.toBe(newPassword);
    expect(user.password).toMatch(/^\$2[aby]\$/);
  });

  test("should not use the same link twice", async () => {
    const token = await requestResetToken("ethan@ethan.com");
    await request(app).post("/user/reset-password").send({ token: token, newPassword: newPassword });
    const response = await request(app).post("/user/reset-password").send({ token: token, newPassword: "Another1234" });

    showLog && console.log(response.body);
    expect(response.status).toBe(400);
    expect(response.body.error).toBe(invalidLink);
    expect((await login("ethan@ethan.com", newPassword)).status).toBe(200);
  });

  test("should stop older reset links from working", async () => {
    const oldToken = await requestResetToken("ethan@ethan.com");
    await requestResetToken("ethan@ethan.com");
    const response = await request(app).post("/user/reset-password").send({ token: oldToken, newPassword: newPassword });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe(invalidLink);
  });

  test("should stop unused login links from working after a reset", async () => {
    const token = await requestResetToken("ethan@ethan.com");
    await request(app).post("/user/reset-password").send({ token: token, newPassword: newPassword });
    const response = await request(app).post("/user/verify-otp").query({ token: otpTokens.validLogin });

    expect(response.status).toBe(400);
  });

  test("should reset with the seeded link", async () => {
    const response = await request(app)
      .post("/user/reset-password")
      .send({ token: otpTokens.validReset, newPassword: newPassword });

    showLog && console.log(response.body);
    expect(response.status).toBe(200);
    expect((await login("raisa@raisa.com", newPassword)).status).toBe(200);
  });

  test("should not reset with an expired or used link", async () => {
    for (const token of [otpTokens.expiredReset, otpTokens.usedReset]) {
      const response = await request(app).post("/user/reset-password").send({ token: token, newPassword: newPassword });

      showLog && console.log(response.body);
      expect(response.status).toBe(400);
      expect(response.body.error).toBe(invalidLink);
    }
  });

  test("should not reset with a link that expired after it was sent", async () => {
    const token = await requestResetToken("ethan@ethan.com");
    await OTPModel.updateOne({ token: OTPToken.hash(token) }, { expiresAt: new Date(Date.now() - 1000) });
    const response = await request(app).post("/user/reset-password").send({ token: token, newPassword: newPassword });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe(invalidLink);
  });

  test("should not reset with a login or invite token", async () => {
    for (const token of [otpTokens.validLogin, otpTokens.validInvite]) {
      const response = await request(app).post("/user/reset-password").send({ token: token, newPassword: newPassword });

      showLog && console.log(response.body);
      expect(response.status).toBe(400);
      expect(response.body.error).toBe(invalidLink);
    }
  });

  test("should not log in with a reset token", async () => {
    const token = await requestResetToken("ethan@ethan.com");
    const response = await request(app).post("/user/verify-otp").query({ token: token });

    expect(response.status).toBe(400);
  });

  test("should not reset a user deactivated after the link was sent", async () => {
    const token = await requestResetToken("ethan@ethan.com");
    await updateUser("ethan@ethan.com", { status: AccountStatus.Deactivated.toString() });
    const response = await request(app).post("/user/reset-password").send({ token: token, newPassword: newPassword });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe(invalidLink);
  });

  test("should reject a new password shorter than 8 characters and keep the link usable", async () => {
    const token = await requestResetToken("ethan@ethan.com");
    const response = await request(app).post("/user/reset-password").send({ token: token, newPassword: "short" });

    showLog && console.log(response.body);
    expect(response.status).toBe(400);
    const retry = await request(app).post("/user/reset-password").send({ token: token, newPassword: newPassword });
    expect(retry.status).toBe(200);
  });

  test("should reject a request with no token", async () => {
    const response = await request(app).post("/user/reset-password").send({ newPassword: newPassword });

    expect(response.status).toBe(400);
  });
});
