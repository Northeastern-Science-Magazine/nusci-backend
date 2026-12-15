import { config as dotenvConfig } from "dotenv";
import UsersAccessor from "../databaseAccessors/userAccessor.js";
import Authorize from "../auth/authorization.js";
import AccountStatus from "../models/enums/accountStatus.js";
import {
  AuthorCreate,
  Login,
  NormalizedEmail,
  PasswordChange,
  PasswordReset,
  OTPRequest,
  PlaceholderUserCreate,
  UserCreate,
  UserInvite,
  UserSignup,
  SelfProfileUpdate,
  UserPrivateResponse,
  UserPublicResponse,
  UserRolesResponse,
  UserRolesUpdate,
} from "../models/zodSchemas/user.js";
import {
  ErrorFailedLogin,
  ErrorForbidden,
  ErrorIncorrectPassword,
  ErrorNotLoggedIn,
  ErrorUnexpected,
  ErrorUserAlreadyExists,
  ErrorUserAlreadyLoggedIn,
  ErrorUserDeactivatedLogin,
  ErrorUserDeniedLogin,
  ErrorUserNotFound,
  ErrorUserPendingLogin,
  ErrorValidation,
  ErrorInvalidInvite,
  ErrorInvalidResetLink,
  HttpError,
} from "../error/errors.js";
import LoginToken from "../auth/token.js";
import Password from "../auth/password.js";
import OTPAccessor from "../databaseAccessors/otpAccessor.js";
import EmailAccessor from "../databaseAccessors/emailAccessor.js";
import { GenerateEmail, ResendEmail } from "../services/email/emailService.js";
import Accounts from "../models/enums/accounts.js";
import EmailType from "../models/enums/emailType.js";

/**
 * UsersController Class
 *
 * This class controls the behaviour of any web request
 * related to Users.
 */
export default class UserController {
  /**
   * apiPostLogin Method
   *
   * This method checks whether or not the request
   * to sign in is valid. Utilizes the getApprovedByEmail
   * UserAccessor method to accomplish this.
   *
   * @param {HTTP REQ} req web request object
   * @param {HTTP RES} res web response
   */
  static async login(req, res) {
    try {
      // parse login request
      const login = Login.safeParse(req.body);
      if (!login.success) {
        throw new ErrorFailedLogin("Bad Request Body");
      }

      // Only a valid token counts; an invalid cookie is overwritten by the new one.
      if (Authorize.isLoggedIn(req)) {
        // already logged in
        throw new ErrorUserAlreadyLoggedIn();
      }
      // check if the user exists and is approved
      const user = await UsersAccessor.getUserByEmail(login.data.email);
      if (!user) {
        //doesn't exist (use generic message)
        throw new ErrorFailedLogin();
      }
      //check if the user is pending
      if (user.status == AccountStatus.Pending.toString()) {
        throw new ErrorUserPendingLogin();
      }
      //check if the user is deactivated
      if (user.status == AccountStatus.Deactivated.toString()) {
        throw new ErrorUserDeactivatedLogin();
      }
      //check if the user is denied
      if (user.status == AccountStatus.Denied.toString()) {
        throw new ErrorUserDeniedLogin();
      }
      // An author an editor added has no password until they sign up from their invite.
      if (!user.password) {
        throw new ErrorFailedLogin();
      }
      //check if password matches
      /**
       * @TODO unhashed passwords should not be sent over HTTP
       * We need to change the login flow to accept a hashed PW from FE,
       * and decrypt both here to verify using same key.
       */
      const decrypted = await Password.compare(login.data.password, user.password);
      if (!decrypted) {
        throw new ErrorFailedLogin();
      }
      dotenvConfig(); // load .env variables

      // sign token and send it in response
      res.cookie(...LoginToken.generate(user));
      res.status(200).json({ message: "Login successful." });
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * sendInvites Method
   *
   * This method sends a single-use signup invite to each given
   * email that does not already have an account.
   *
   * @param {HTTP REQ} req web request object, contains the emails and roles to invite
   * @param {HTTP RES} res web response object
   */
  static async sendInvites(req, res) {
    try {
      const invite = UserInvite.safeParse(req.body);
      if (!invite.success) {
        throw new ErrorValidation("Invite validation failed.");
      }

      const inviter = await UsersAccessor.getUserIdByEmail(Authorize.getEmail(req));
      const invited = [];
      const skipped = [];
      const failed = [];

      // Set removes duplicates so one request never sends someone two invites.
      for (const email of new Set(invite.data.to)) {
        try {
          // An author an editor added (no password yet) can still be invited,
          // so an admin can resend an invite that failed to send.
          const existing = await UsersAccessor.getUserByEmail(email);
          if (existing?.password) {
            skipped.push(email);
            continue;
          }

          const inviteEmail = await GenerateEmail.InviteUser({
            to: [email],
            roles: invite.data.roles,
            invitedBy: inviter._id,
          });
          await ResendEmail.sendEmailWithTemplate(inviteEmail);
          await UserController.saveEmailRecord(inviteEmail);
          invited.push(email);
        } catch (e) {
          // One failed address does not stop the rest of the list.
          failed.push(email);
        }
      }

      res.status(200).json({ invited: invited, skipped: skipped, failed: failed });
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * saveEmailRecord Method
   *
   * This method saves a record of a sent invite or OTP email and never throws.
   *
   * @param {Object} sentEmail the email that was sent
   */
  static async saveEmailRecord(sentEmail) {
    try {
      // The url holds the raw token, so it is left out of the stored record.
      await EmailAccessor.createEmail({ ...sentEmail, variables: {} });
    } catch (e) {
      // The email is already sent, so a failed record is not a failed send.
    }
  }

  /**
   * createAuthor Method
   *
   * This method lets an editor add an author who has no account yet, so
   * they can be credited on an article right away. It saves an approved
   * author account with no password and emails them a signup invite;
   * signing up from it finishes that same account.
   *
   * @param {HTTP REQ} req web request object, contains firstName, lastName, and email
   * @param {HTTP RES} res web response object
   */
  static async createAuthor(req, res) {
    try {
      const author = AuthorCreate.safeParse(req.body);
      if (!author.success) {
        throw new ErrorValidation("Author validation failed.");
      }

      const { firstName, lastName, email } = author.data;
      if (await UsersAccessor.getUserByEmail(email)) {
        throw new ErrorUserAlreadyExists();
      }

      const creator = await UsersAccessor.getUserIdByEmail(Authorize.getEmail(req));
      if (!creator) {
        throw new ErrorUserNotFound();
      }
      const placeholder = PlaceholderUserCreate.safeParse({
        firstName: firstName,
        lastName: lastName,
        email: email,
        roles: [Accounts.Author.toString()],
        status: AccountStatus.Approved.toString(),
        approvingUser: creator._id.toString(),
        creationTime: new Date(),
        modificationTime: new Date(),
      });
      if (!placeholder.success) {
        throw new ErrorUnexpected("Author produced an invalid user.");
      }

      try {
        await UsersAccessor.createUser(placeholder.data);
      } catch (e) {
        // 11000 is MongoDB's duplicate key error
        throw e.code === 11000 ? new ErrorUserAlreadyExists() : e;
      }

      // The account is what the article needs, so a failed email is reported, not thrown.
      // An admin can resend it from the invite page.
      let invited = true;
      try {
        const inviteEmail = await GenerateEmail.InviteUser({
          to: [email],
          roles: [Accounts.Author.toString()],
          invitedBy: creator._id,
        });
        await ResendEmail.sendEmailWithTemplate(inviteEmail);
        await UserController.saveEmailRecord(inviteEmail);
      } catch (e) {
        invited = false;
      }

      res.status(201).json({ name: `${firstName} ${lastName}`, email: email, invited: invited });
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * getInvite Method
   *
   * This method returns the email an invite belongs to, so the
   * signup page can show it. It does not use up the invite.
   *
   * @param {HTTP REQ} req web request object, contains the token query
   * @param {HTTP RES} res web response object
   */
  static async getInvite(req, res) {
    try {
      const { token } = req.query;
      // ?token=a&token=b arrives as an array, which cannot be hashed.
      if (typeof token !== "string") {
        throw new ErrorInvalidInvite();
      }

      const otpRecord = await OTPAccessor.findValidOTP(token, "invite");
      if (!otpRecord) {
        throw new ErrorInvalidInvite();
      }

      // Prefill the name an editor entered when they added this author.
      const placeholder = await UsersAccessor.getUserByEmail(otpRecord.email);
      if (placeholder && !placeholder.password) {
        res.status(200).json({
          email: otpRecord.email,
          firstName: placeholder.firstName,
          lastName: placeholder.lastName,
        });
        return;
      }

      res.status(200).json({ email: otpRecord.email });
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * signup Method
   *
   * This method creates an approved account from an invite and
   * logs the new user in.
   *
   * @param {HTTP REQ} req web request object, contains the token, password, and name fields
   * @param {HTTP RES} res web response object
   */
  static async signup(req, res) {
    try {
      const signup = UserSignup.safeParse(req.body);
      if (!signup.success) {
        throw new ErrorValidation("Signup validation failed.");
      }

      // Only a valid token counts; an invalid cookie is overwritten by the new one.
      if (Authorize.isLoggedIn(req)) {
        throw new ErrorUserAlreadyLoggedIn();
      }

      const { token, password, firstName, lastName, graduationYear } = signup.data;
      const invite = await OTPAccessor.verifyOTPRecord(token, "invite");
      if (!invite.success) {
        throw new ErrorInvalidInvite();
      }

      let user;
      try {
        const existing = await UsersAccessor.getUserByEmail(invite.email);
        // The invite stays used here, since this email can no longer sign up anyway.
        if (existing?.password) {
          throw new ErrorUserAlreadyExists();
        }

        if (existing) {
          // An editor added this author already, so finish that account instead of
          // making a new one. It keeps its articles, and gains the invite's roles.
          user = await UsersAccessor.claimPlaceholderUser(invite.email, {
            firstName: firstName,
            lastName: lastName,
            graduationYear: graduationYear,
            roles: [...new Set([...existing.roles, ...invite.roles])],
            status: AccountStatus.Approved.toString(),
            password: await Password.hash(password, 10),
            modificationTime: new Date(),
          });
          // Someone else finished signing up for it in the meantime.
          if (!user) {
            throw new ErrorUserAlreadyExists();
          }
        } else {
          const userCreate = UserCreate.safeParse({
            firstName: firstName,
            lastName: lastName,
            graduationYear: graduationYear,
            // Email, roles, and approver come from the invite, never the request body.
            email: invite.email,
            roles: [...invite.roles],
            status: AccountStatus.Approved.toString(),
            approvingUser: invite.invitedBy?.toString(),
            password: await Password.hash(password, 10),
            creationTime: new Date(),
            modificationTime: new Date(),
          });
          if (!userCreate.success) {
            throw new ErrorUnexpected("Invite produced an invalid user.");
          }
          user = await UsersAccessor.createUser(userCreate.data);
        }
      } catch (e) {
        // 11000 is MongoDB's duplicate key error
        const alreadyExists = e instanceof ErrorUserAlreadyExists || e.code === 11000;
        // An existing account keeps the invite used; any other failure is server-side
        if (!alreadyExists) {
          await OTPAccessor.releaseOTPRecord(token);
        }
        throw e.code === 11000 ? new ErrorUserAlreadyExists() : e;
      }

      res.cookie(...LoginToken.generate(user));
      res.status(201).json({ message: "Signup successful." });
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * @TODO fix this method
   *
   * postDeactivateProfile Method
   *
   * This method dispatches to the user accessor where the email passed
   * from the Auth getEmail() method is then deactivated.
   *
   * @param {HTTP REQ} req web request information for signup
   * @param {HTTP RES} res web response object
   */
  // static async deactivateUser(req, res) {
  //   try {
  //     await UsersAccessor.deactivateUserByEmail(Authorize.getEmail(req));
  //     res.redirect("/logout");
  //   } catch (e) {
  //     if (e instanceof HttpError) {
  //       e.throwHttp(req, res);
  //     } else {
  //       new ErrorUnexpected(e.message).throwHttp(req, res);
  //     }
  //   }
  // }

  /**
   * @TODO FIX
   *
   * postDeleteProfile Method
   *
   * This method dispatches to the user accessor where the email passed
   * from the Auth getEmail() method is then deleted and so is all associated work.
   *
   * @param {HTTP REQ} req web request information for signup
   * @param {HTTP RES} res web response object
   */
  // static async deleteUser(req, res) {
  //   try {
  //     await UsersAccessor.deleteUserByEmail(Authorize.getEmail(req));
  //     res.redirect("/logout");
  //   } catch (e) {
  //     if (e instanceof HttpError) {
  //       e.throwHttp(req, res);
  //     } else {
  //       new ErrorUnexpected(e.message).throwHttp(req, res);
  //     }
  //   }
  // }

  /**
   * getMyProfile Method
   *
   * This method retrieves the profile of the logged-in user.
   *
   * @param {HTTP REQ} req web request object
   * @param {HTTP RES} res web response object
   */
  static async getMyProfile(req, res) {
    try {
      const email = Authorize.getEmail(req);
      const user = await UsersAccessor.getUserByEmail(email).then((_) => _?.toObject());

      if (!user) {
        throw new ErrorUserNotFound();
      }

      if (user.approvingUser) {
        user.approvingUser = user.approvingUser.toString();
      }

      const userResponse = await UserPrivateResponse.omit({ password: true }).safeParseAsync(user);
      if (!userResponse.success) {
        throw new ErrorValidation("Outgoing response validation failed");
      }

      res.status(200).json(userResponse.data);
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * updateMyProfile Method
   *
   * This method updates the profile of the logged-in user with the
   * given fields and returns the updated profile.
   *
   * @param {HTTP REQ} req web request object
   * @param {HTTP RES} res web response object
   */
  static async updateMyProfile(req, res) {
    try {
      const email = Authorize.getEmail(req);

      const update = await SelfProfileUpdate.safeParseAsync({ ...req.body, modificationTime: new Date() });
      if (!update.success) {
        throw new ErrorValidation("Update profile validation failed.");
      }

      const user = await UsersAccessor.updateUserByEmail(email, update.data).then((_) => _?.toObject());
      if (!user) {
        throw new ErrorUserNotFound();
      }

      if (user.approvingUser) {
        user.approvingUser = user.approvingUser.toString();
      }

      const userResponse = await UserPrivateResponse.omit({ password: true }).safeParseAsync(user);
      if (!userResponse.success) {
        throw new ErrorValidation("Outgoing response validation failed");
      }

      res.status(200).json(userResponse.data);
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * changeMyPassword Method
   *
   * Changes the logged-in user's password after checking their current one.
   * Existing login cookies stay valid until they expire.
   *
   * @param {HTTP REQ} req web request object, contains currentPassword and newPassword
   * @param {HTTP RES} res web response object
   */
  static async changeMyPassword(req, res) {
    try {
      const change = PasswordChange.safeParse(req.body);
      if (!change.success) {
        throw new ErrorValidation(change.error.issues[0]?.message ?? "Password change validation failed.");
      }
      const { currentPassword, newPassword } = change.data;

      const email = Authorize.getEmail(req);
      const user = await UsersAccessor.getUserByEmail(email);
      if (!user) {
        throw new ErrorUserNotFound();
      }

      if (!user.password || !(await Password.compare(currentPassword, user.password))) {
        throw new ErrorIncorrectPassword();
      }

      await UsersAccessor.updateUserByEmail(email, {
        password: await Password.hash(newPassword, 10),
        modificationTime: new Date(),
      });

      res.status(200).json({ message: "Password updated." });
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * getPublicProfile Method
   *
   * This method retrieves the public profile of a user by their email.
   *
   * @param {HTTP REQ} req web request object
   * @param {HTTP RES} res web response object
   */
  static async getPublicUserByEmail(req, res) {
    try {
      const parsedEmail = NormalizedEmail.safeParse(req.params.email);
      if (!parsedEmail.success) {
        throw new ErrorUserNotFound();
      }
      const user = await UsersAccessor.getUserByEmail(parsedEmail.data).then((_) => _?.toObject());

      if (!user) {
        //return the user not found error here: or else ErrorValidation will also be
        // thrown due to null response from getUserByEmail when using .toObject() on null.
        throw new ErrorUserNotFound();
      }

      const userResponse = await UserPublicResponse.safeParseAsync(user);
      if (!userResponse.success) {
        throw new ErrorValidation("Outgoing response validation failed.");
      }

      res.status(200).json(userResponse.data);
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * getPublicUsersByRole Method
   *
   * This method retrieves the public profiles of all approved
   * users with the given role, sorted by last then first name.
   *
   * @param {HTTP REQ} req web request object
   * @param {HTTP RES} res web response object
   */
  static async getPublicUsersByRole(req, res) {
    try {
      const account = Accounts.toAccount(req.params.role);
      if (account === Accounts.None) {
        throw new ErrorValidation("Invalid Accounts enum given.");
      }

      const users = await UsersAccessor.getApprovedUsersByRole(account.role);

      // validate each user separately so one bad record doesn't fail the whole listing
      const results = await Promise.all(users.map((user) => UserPublicResponse.safeParseAsync(user)));
      const usersResponse = [];
      results.forEach((result, i) => {
        if (result.success) {
          usersResponse.push(result.data);
        } else {
          console.log(`Skipping invalid user in role listing: ${users[i].email}`);
        }
      });

      res.status(200).json(usersResponse);
    } catch (e) {
      console.log(e.message);
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * resolveUserApprovals Method
   *
   * This method updates the status of lists of pending users to deny or approve them.
   *
   * @param {HTTP REQ} req web request object, contains 2 lists of emails to approve or deny.
   * @param {HTTP RES} res web response object.
   */
  // static async resolveUserApprovals(req, res) {
  //   try {
  //     const approvals = UserApprovals.safeParse(req.body);
  //     if (!approvals.success) {
  //       throw new ErrorValidation("Approvals validation failed.");
  //     }
  //
  //     const approveUsers = approvals.data.approve ?? [];
  //     const denyUsers = approvals.data.deny ?? [];
  //     const allUsers = [...approveUsers, ...denyUsers];
  //
  //     //check if the users given exists and are pending
  //     for (const email of allUsers) {
  //       //check if the user exists and is pending
  //       try {
  //         const user = await UsersAccessor.getUserByEmail(email);
  //         if (user.status !== AccountStatus.Pending.toString()) {
  //           throw new ErrorUserStatusAlreadyResolved();
  //         }
  //       } catch (e) {
  //         throw new ErrorUserNotFound();
  //       }
  //     }
  //
  //     //approve the users
  //     for (const email of approveUsers) {
  //       await UsersAccessor.approveUserByEmail(email);
  //     }
  //
  //     //deny the users
  //     for (const email of denyUsers) {
  //       await UsersAccessor.denyUserByEmail(email);
  //     }
  //
  //     res.status(201).json({ message: "All users resolved successfully." });
  //   } catch (e) {
  //     if (e instanceof HttpError) {
  //       e.throwHttp(req, res);
  //     } else {
  //       new ErrorUnexpected(e.message).throwHttp(req, res);
  //     }
  //   }
  // }

  /**
   * @TODO FIX
   *
   * @param {HTTP REQ} req
   * @param {HTTP RES} res
   */
  // static async updateUser(req, res) {
  //   try {
  //     Validate.incoming(req.body, {
  //       email: { type: string, required: true },
  //       role: { type: string, required: true },
  //       information: {
  //         type: object,
  //         properties: {
  //           year: { type: integer },
  //           major: { type: string },
  //           bio: { type: string },
  //           image: { type: string },
  //         },
  //       },
  //     });

  //     // Update the password if provided (might be a nifty feature for the future)
  //     if (req.body.password) {
  //       req.body.password = await bcrypt.hash(req.body.password, 10);
  //     }

  //     // Update the user in the database
  //     const updatedUserData = await UsersAccessor.updateUser(updatedUser);
  //     if (!updatedUserData) {
  //       // Handle case where the user is not found
  //       throw new ErrorUserNotFound();
  //     }

  //     res.status(200).json(updatedUserData);
  //   } catch (e) {
  //     if (e instanceof HttpError) {
  //       e.throwHttp(req, res);
  //     } else {
  //       new ErrorUnexpected(e.message).throwHttp(req, res);
  //     }
  //   }
  // }

  /**
   * Gets the currently signed in user's role.
   *
   * Used for FE Middleware Authentication
   *
   * @param {HTTP REQ} req
   * @param {HTTP RES} res
   */
  static getMyRoles(req, res) {
    try {
      const roles = Authorize.getRoles(req, res);
      res.json({ roles: roles });
    } catch (e) {
      if (e instanceof ErrorNotLoggedIn || e instanceof ErrorFailedLogin) {
        // No Role
        res.json({ roles: [] });
      } else if (e instanceof HttpError) {
        // Some other error
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * Removes the user's login cookie from browser.
   *
   * @param {HTTP REQ} req
   * @param {HTTP RES} res
   */
  // static logout(req, res) {
  //   res.clearCookie("token");
  //   res.status(200).json({ message: "Successfully logged out." });
  // }

  /**
   * requestOTP Method
   *
   * This method emails a one-time link to the given email if it
   * belongs to an approved account that has signed up.
   *
   * @param {HTTP REQ} req web request object, contains the email
   * @param {HTTP RES} res web response object
   */
  static async requestOTP(req, res) {
    try {
      const otpRequest = OTPRequest.safeParse(req.body);
      if (!otpRequest.success) {
        throw new ErrorValidation("OTP request validation failed.");
      }

      const email = otpRequest.data.email;
      const user = await UsersAccessor.getUserByEmail(email);

      // Only accounts that can log in get a link: approved, with a password from signup.
      if (user?.password && user.status == AccountStatus.Approved.toString()) {
        await OTPAccessor.invalidateLoginOTPs(email);
        const otpEmail = await GenerateEmail.OTP({ to: [email], type: EmailType.OTP.toString() });
        await ResendEmail.sendEmailWithTemplate(otpEmail);
        await UserController.saveEmailRecord(otpEmail);
      }

      // The same response for every email, so it doesn't reveal which ones have accounts.
      res.status(200).json({ message: "If an account exists for this email, a link was sent." });
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * requestPasswordReset Method
   *
   * This method emails a password reset link to the given email if it
   * belongs to an approved account that has signed up.
   *
   * @param {HTTP REQ} req web request object, contains the email
   * @param {HTTP RES} res web response object
   */
  static async requestPasswordReset(req, res) {
    try {
      const resetRequest = OTPRequest.safeParse(req.body);
      if (!resetRequest.success) {
        throw new ErrorValidation("Password reset request validation failed.");
      }

      const email = resetRequest.data.email;
      const user = await UsersAccessor.getUserByEmail(email);

      // The same accounts that can log in. An author an editor added signs up from their invite instead.
      if (user?.password && user.status == AccountStatus.Approved.toString()) {
        // Only the newest reset link works.
        await OTPAccessor.invalidateOTPs(email, "reset_password");
        const resetEmail = await GenerateEmail.ResetPassword({ to: [email] });
        await ResendEmail.sendEmailWithTemplate(resetEmail);
        await UserController.saveEmailRecord(resetEmail);
      }

      // The same response for every email, so it doesn't reveal which ones have accounts.
      res.status(200).json({ message: "If an account exists for this email, a reset link was sent." });
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * resetPassword Method
   *
   * This method sets a new password using an emailed reset link. The link
   * works once, and every other reset and login link for the account stops
   * working. Existing login cookies stay valid until they expire.
   *
   * @param {HTTP REQ} req web request object, contains token and newPassword
   * @param {HTTP RES} res web response object
   */
  static async resetPassword(req, res) {
    try {
      const reset = PasswordReset.safeParse(req.body);
      if (!reset.success) {
        throw new ErrorValidation(reset.error.issues[0]?.message ?? "Password reset validation failed.");
      }
      const { token, newPassword } = reset.data;

      const { success, email } = await OTPAccessor.verifyOTPRecord(token, "reset_password");
      if (!success) {
        throw new ErrorInvalidResetLink();
      }

      // The account may have changed since the link was sent.
      const user = await UsersAccessor.getUserByEmail(email);
      if (!user?.password || user.status != AccountStatus.Approved.toString()) {
        throw new ErrorInvalidResetLink();
      }

      try {
        await UsersAccessor.updateUserByEmail(email, {
          password: await Password.hash(newPassword, 10),
          modificationTime: new Date(),
        });
      } catch (e) {
        // The password didn't change, so the link can be used again.
        await OTPAccessor.releaseOTPRecord(token);
        throw e;
      }

      // Links sent before the reset could have gone to whoever had the old password.
      await OTPAccessor.invalidateOTPs(email, "reset_password");
      await OTPAccessor.invalidateLoginOTPs(email);

      res.status(200).json({ message: "Password reset." });
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * Verifies the OTP
   *
   * @param {HTTP REQ} req
   * @param {HTTP RES} res
   */
  static async verifyOTPLink(req, res) {
    try {
      const { token } = req.query;
      if (!token) {
        throw new ErrorFailedLogin();
      }

      const { success, email } = await OTPAccessor.verifyOTPRecord(token, "login");

      if (!success) {
        throw new ErrorFailedLogin();
      }

      const user = await UsersAccessor.getUserByEmail(email);

      // An author an editor added must sign up from their invite first.
      if (!user || !user.password) {
        throw new ErrorFailedLogin();
      }
      // The same status checks as the password login, so a link can't get around them.
      if (user.status == AccountStatus.Pending.toString()) {
        throw new ErrorUserPendingLogin();
      }
      if (user.status == AccountStatus.Deactivated.toString()) {
        throw new ErrorUserDeactivatedLogin();
      }
      if (user.status == AccountStatus.Denied.toString()) {
        throw new ErrorUserDeniedLogin();
      }

      res.cookie(...LoginToken.generate(user));
      res.status(200).json({ message: "Login successful." });
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * Gets a basic list of all users
   * name (full)
   * email
   *
   * Used for dropdowns etc in FE
   *
   * @param {Request} req
   * @param {Response} res
   */
  static async getBasicUserList(req, res) {
    try {
      const users = await UsersAccessor.getUserByRole(Accounts.Author.role);
      const basicUsers = users.map((user) => {
        return {
          name: `${user.firstName} ${user.lastName}`,
          email: user.email,
        };
      });
      res.status(200).json(basicUsers);
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * getUserRoleList Method
   *
   * This method lists every approved user and their roles,
   * sorted by last name, for admins managing roles.
   *
   * @param {HTTP REQ} req web request object
   * @param {HTTP RES} res web response object
   */
  static async getUserRoleList(req, res) {
    try {
      const users = (await UsersAccessor.getUserByStatus(AccountStatus.Approved.toString()))
        .map((user) => user.toObject())
        .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName));

      const usersResponse = await UserRolesResponse.array().safeParseAsync(users);
      if (!usersResponse.success) {
        throw new ErrorValidation("Outgoing response validation failed.");
      }

      res.status(200).json(usersResponse.data);
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }

  /**
   * updateUserRoles Method
   *
   * This method replaces the roles of the user with the given email.
   * Admins can change anyone's roles except their own.
   *
   * @param {HTTP REQ} req web request object, contains the email param and the new roles
   * @param {HTTP RES} res web response object
   */
  static async updateUserRoles(req, res) {
    try {
      const parsedEmail = NormalizedEmail.safeParse(req.params.email);
      if (!parsedEmail.success) {
        throw new ErrorUserNotFound();
      }
      const email = parsedEmail.data;
      if (email === Authorize.getEmail(req).toLowerCase()) {
        throw new ErrorForbidden("Admins cannot change their own roles.");
      }

      const update = UserRolesUpdate.safeParse(req.body);
      if (!update.success) {
        throw new ErrorValidation("Roles update validation failed.");
      }

      const user = await UsersAccessor.updateUserByEmail(email, {
        roles: [...new Set(update.data.roles)],
        modificationTime: new Date(),
      }).then((_) => _?.toObject());
      if (!user) {
        throw new ErrorUserNotFound();
      }

      const userResponse = await UserRolesResponse.safeParseAsync(user);
      if (!userResponse.success) {
        throw new ErrorValidation("Outgoing response validation failed.");
      }

      res.status(200).json(userResponse.data);
    } catch (e) {
      if (e instanceof HttpError) {
        e.throwHttp(req, res);
      } else {
        new ErrorUnexpected(e.message).throwHttp(req, res);
      }
    }
  }
}
