import { Resend } from "resend";
import { ErrorUnexpected } from "../../error/errors.js";
import OTPToken from "../../auth/opt.js";
import OTPAccessor from "../../databaseAccessors/otpAccessor.js";
import EmailType from "../../models/enums/emailType.js";

// Invites last 7 days and password resets one hour; login links keep the 15-minute default.
const INVITE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_PASSWORD_EXPIRY_MS = 60 * 60 * 1000;

/**
 * Returns an email in the following format:

    to: String[]
    from: String
    type: EmailType
    variables: Object

 * Each function is a set of specific instructions to
 * generate that email object.
 */
export class GenerateEmail {
  static Custom(customEmail) {}

  static Deadline(deadlineEmail) {}

  /**
   * InviteUser Method
   *
   * This method creates a single-use signup invite for one
   * recipient and returns the email to send.
   *
   * @param {Object} inviteUserEmail { to: [email], roles, invitedBy }
   * @returns {Object} email object { from, to, type, variables }
   */
  static async InviteUser(inviteUserEmail) {
    const { to, roles, invitedBy } = inviteUserEmail;
    // One recipient per call so each person gets their own token.
    if (to.length !== 1) {
      throw new ErrorUnexpected("InviteUser takes exactly one recipient.");
    }

    const { token, hash } = OTPToken.generate();
    await OTPAccessor.createOTPRecord(to[0], hash, {
      purpose: "invite",
      roles: roles,
      invitedBy: invitedBy,
      expiresAt: new Date(Date.now() + INVITE_EXPIRY_MS),
    });

    return {
      from: "NU Sci Magazine <sign-up@no-reply.nuscimagazine.com>",
      to: to,
      type: EmailType.Invite_User.toString(),
      variables: {
        url: `${process.env.FRONTEND_URL}/signup?token=${token}`,
      },
    };
  }

  static Reminder(reminderEmail) {
    return {
      from: "NU Sci Magazine <sign-up@no-reply.nuscimagazine.com>",
      to: reminderEmail.to,
      type: reminderEmail.type,
      variables: {
        reminderTitle: reminderEmail.reminderTitle,
        reminderDate: reminderEmail.reminderDate,
      },
    };
  }

  /**
   * ResetPassword Method
   *
   * This method creates a single-use password reset link for one
   * recipient and returns the email to send.
   *
   * @param {Object} resetPasswordEmail { to: [email] }
   * @returns {Object} email object { from, to, type, variables }
   */
  static async ResetPassword(resetPasswordEmail) {
    const { to } = resetPasswordEmail;
    // One recipient per call, since the token resets the one account it is saved for.
    if (to.length !== 1) {
      throw new ErrorUnexpected("ResetPassword takes exactly one recipient.");
    }

    const { token, hash } = OTPToken.generate();
    await OTPAccessor.createOTPRecord(to[0], hash, {
      purpose: "reset_password",
      expiresAt: new Date(Date.now() + RESET_PASSWORD_EXPIRY_MS),
    });

    return {
      from: "NU Sci Magazine <sign-up@no-reply.nuscimagazine.com>",
      to: to,
      type: EmailType.Reset_Password.toString(),
      variables: {
        url: `${process.env.FRONTEND_URL}/reset-password?token=${token}`,
      },
    };
  }

  static async OTP(otpEmail) {
    // One recipient per call, since the token logs in as the one address it is saved for.
    if (otpEmail.to.length !== 1) {
      throw new ErrorUnexpected("OTP takes exactly one recipient.");
    }

    const { token, hash } = OTPToken.generate();
    await OTPAccessor.createOTPRecord(otpEmail.to[0], hash);
    return {
      from: "NU Sci Magazine <sign-up@no-reply.nuscimagazine.com>",
      to: otpEmail.to,
      type: otpEmail.type,
      variables: {
        url: `${process.env.FRONTEND_URL}/otp/verify?token=${token}`,
      },
    };
  }

  static ArticlePitch(pitch, recipients) {
    return {
      from: "NU Sci Magazine <pitch@no-reply.nuscimagazine.com>",
      to: recipients,
      type: EmailType.Article_Pitch.toString(),
      variables: {
        name: pitch.name,
        email: pitch.email,
        topic: pitch.topic,
        draftUrl: pitch.draftUrl || "No draft provided.",
      },
    };
  }
}

export class ResendEmail {
  static async sendEmailWithTemplate(email) {
    try {
      const { from, to, type, variables } = email;
      const resend = new Resend(process.env.RESEND_API_KEY);

      const { data, error } = await resend.emails.send({
        from: from,
        to: to,
        template: {
          id: type,
          variables: variables,
        },
      });

      if (error) {
        console.error("Resend email send failed:", error);
        throw new ErrorUnexpected("Email send failed.");
      }

      return data;
    } catch (e) {
      if (e instanceof ErrorUnexpected) throw e;
      throw new ErrorUnexpected("Email send not reached.");
    }
  }
}
