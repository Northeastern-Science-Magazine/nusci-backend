import express from "express";
import UserController from "../controllers/userController.js";
import Authorize from "../auth/authorization.js";
import Accounts from "../models/enums/accounts.js";

/* Controls Routing for Users */

const user = express.Router();

user.route("/login").post(UserController.login);
user.route("/signup").post(UserController.signup);
user
  .route("/invite")
  .post(Authorize.allow([Accounts.Admin]), UserController.sendInvites)
  .get(UserController.getInvite);
user.route("/author").post(Authorize.allow([Accounts.Admin, Accounts.Editor]), UserController.createAuthor);
// user.route("/filter");
user.route("/email/:email").get(UserController.getPublicUserByEmail);
user.route("/role/:role").get(UserController.getPublicUsersByRole);
user.route("/otp").post(UserController.requestOTP);
user.route("/verify-otp").post(UserController.verifyOTPLink);
user.route("/forgot-password").post(UserController.requestPasswordReset);
user.route("/reset-password").post(UserController.resetPassword);
user
  .route("/me")
  .get(Authorize.allow(Accounts.list()), UserController.getMyProfile)
  .patch(Authorize.allow(Accounts.list()), UserController.updateMyProfile);
user.route("/me/password").patch(Authorize.allow(Accounts.list()), UserController.changeMyPassword);
user.route("/roles").get(UserController.getMyRoles);
user.route("/roles/:email").patch(Authorize.allow([Accounts.Admin]), UserController.updateUserRoles);
user.route("/list/basic").get(Authorize.allow(Accounts.list()), UserController.getBasicUserList);
user.route("/list/roles").get(Authorize.allow([Accounts.Admin]), UserController.getUserRoleList);

export default user;
